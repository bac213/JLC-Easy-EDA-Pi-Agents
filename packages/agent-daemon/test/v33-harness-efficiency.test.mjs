import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const harnessMod = await import(
  "../../agent-assets/extensions/eda-tools/harness/index.ts"
);

const {
  AGENT_HARNESS_CONFIG_FILENAME,
  CONSTRAINT_LEDGER_REL_PATH,
  DEFAULT_EARLY_COMPACT_RATIO,
  DEFAULT_EARLY_COMPACT_ROLES,
  LONG_PROMPT_CACHE_TTL_MS,
  MAX_CONSTRAINT_LEDGER_TOKENS,
  MESSAGES_PROTOCOL_PROMPT_CACHE_TTL_MS,
  POST_COMPACT_REMINDER_CUSTOM_TYPE,
  TOOL_AVAILABILITY_CUSTOM_TYPE,
  TOOL_AVAILABILITY_NOTICE_TAG,
  FrozenTurnPrefixes,
  buildCompactionCustomInstructions,
  buildUnavailableToolResult,
  collectEdaConstraintSnapshot,
  compareContextPrefix,
  computeCachePolicyFingerprint,
  defaultAgentHarnessConfig,
  estimateLedgerTokens,
  isEarlyCompactEnabledForRole,
  isUnavailableFrozenTool,
  parseAgentHarnessConfig,
  parseCompactionConfig,
  readAgentHarnessConfig,
  registerHarnessEfficiency,
  renderConstraintLedgerMarkdown,
  renderToolAvailabilityNotice,
  resolvePromptCacheTtlMs,
  writeConstraintLedger,
} = harnessMod;

function createTempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createExtensionMock(t, opts = {}) {
  const piHomeDir = createTempDir(t, "harness-pihome-");
  const cwd = createTempDir(t, "harness-cwd-");

  if (opts.harnessConfig) {
    writeFileSync(
      join(piHomeDir, AGENT_HARNESS_CONFIG_FILENAME),
      JSON.stringify(opts.harnessConfig, null, 2),
      "utf8",
    );
  }

  let toolsConfigState = {
    visionEnabled: opts.visionEnabled ?? true,
    ocrEnabled: opts.ocrEnabled ?? true,
    memoryEnabled: opts.memoryEnabled ?? true,
  };
  const toolsConfigPath = join(piHomeDir, "tools-config.json");
  const writeToolsConfig = (next) => {
    toolsConfigState = { ...toolsConfigState, ...next };
    writeFileSync(
      toolsConfigPath,
      JSON.stringify(
        {
          vision: { enabled: toolsConfigState.visionEnabled },
          ocr: { enabled: toolsConfigState.ocrEnabled },
          memory: { enabled: toolsConfigState.memoryEnabled },
        },
        null,
        2,
      ),
      "utf8",
    );
  };
  writeToolsConfig({});

  let advisorToolEnabled = opts.advisorToolEnabled ?? true;
  let advisorGuidance = opts.advisorGuidance ?? "Use eda_advisor when stuck on routing strategy.";

  const registeredTools = [
    "read",
    "eda_project_overview",
    "eda_analyze_image",
    "ocr_datasheet_pages",
    "search_parts_memory",
    "eda_advisor",
  ];
  let activeTools = [...(opts.initialActiveTools ?? registeredTools)];
  const setActiveToolsCalls = [];
  const compactCalls = [];
  const handlers = new Map();
  let nowMs = opts.startNowMs ?? 1_700_000_000_000;

  const pi = {
    on(eventName, fn) {
      handlers.set(eventName, [...(handlers.get(eventName) ?? []), fn]);
      return () => {};
    },
    getActiveTools() {
      return [...activeTools];
    },
    getAllTools() {
      return registeredTools.map((name) => ({ name }));
    },
    setActiveTools(next) {
      activeTools = [...next];
      setActiveToolsCalls.push([...next]);
    },
  };

  let currentModel = opts.model ?? {
    provider: "anthropic",
    api: "anthropic-messages",
    id: "claude-sonnet-4-6",
  };
  let contextUsage = opts.contextUsage ?? {
    tokens: 40_000,
    contextWindow: 200_000,
    percent: 20,
  };
  let hasPending = false;
  const sessionId = opts.sessionId ?? "sess-v33-1";
  const sessionFile = join(cwd, ".eda-agent", "sessions", `${sessionId}.jsonl`);

  const makeCtx = (overrides = {}) => ({
    cwd,
    model: currentModel,
    hasPendingMessages: () => hasPending,
    getContextUsage: () => contextUsage,
    compact: (compactOpts) => {
      compactCalls.push(compactOpts ?? {});
      if (opts.autoCompleteCompact) {
        compactOpts?.onComplete?.({ summary: "ok", firstKeptEntryId: "e1", tokensBefore: 120000 });
      }
    },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => sessionFile,
    },
    ...overrides,
  });

  const readToolsFromDisk = () => {
    const raw = JSON.parse(readFileSync(toolsConfigPath, "utf8"));
    return {
      visionEnabled: raw?.vision?.enabled === true,
      ocrEnabled: raw?.ocr?.enabled === true,
      memoryEnabled: raw?.memory?.enabled !== false,
    };
  };

  const harness = registerHarnessEfficiency(pi, {
    role: opts.role ?? "selection",
    piHomeDir,
    readToolsEnabledState: readToolsFromDisk,
    isAdvisorToolEnabled: () => advisorToolEnabled,
    getAdvisorSystemPromptGuidance: () => advisorGuidance,
    now: () => nowMs,
    cooldownTurns: opts.cooldownTurns,
  });

  const emit = (eventName, event = {}, ctxOverrides = {}) => {
    let last;
    const ctx = makeCtx(ctxOverrides);
    for (const fn of handlers.get(eventName) ?? []) {
      const res = fn(event, ctx);
      if (res !== undefined) last = res;
    }
    return last;
  };

  return {
    piHomeDir,
    cwd,
    sessionFile,
    pi,
    harness,
    emit,
    setActiveToolsCalls,
    compactCalls,
    getActiveTools: () => [...activeTools],
    writeToolsConfig,
    setAdvisorToolEnabled: (v) => {
      advisorToolEnabled = v;
    },
    setAdvisorGuidance: (v) => {
      advisorGuidance = v;
    },
    setModel: (m) => {
      currentModel = m;
    },
    setContextUsage: (u) => {
      contextUsage = u;
    },
    setHasPending: (v) => {
      hasPending = v;
    },
    advanceNow: (deltaMs) => {
      nowMs += deltaMs;
    },
  };
}

test("1. agent-harness-config.json defaults, clamping [0.35..0.90], role matching, and compaction config parsing", (t) => {
  const piHome = createTempDir(t, "harness-cfg-");

  // Missing file -> defaults
  const def = readAgentHarnessConfig(piHome);
  assert.deepEqual(def, defaultAgentHarnessConfig());
  assert.equal(def.version, 1);
  assert.equal(def.windowFreezeEnabled, true);
  assert.equal(def.earlyCompactEnabled, true);
  assert.equal(def.earlyCompactRatio, DEFAULT_EARLY_COMPACT_RATIO);
  assert.deepEqual(def.earlyCompactRoles, [...DEFAULT_EARLY_COMPACT_ROLES]);
  assert.equal(def.constraintLedgerEnabled, true);
  assert.equal(def.prefixTelemetryEnabled, true);

  // Clamping low & high bounds
  assert.equal(parseAgentHarnessConfig({ earlyCompactRatio: 0.1 }).earlyCompactRatio, 0.35);
  assert.equal(parseAgentHarnessConfig({ earlyCompactRatio: 0.99 }).earlyCompactRatio, 0.9);
  assert.equal(parseAgentHarnessConfig({ earlyCompactRatio: "0.72" }).earlyCompactRatio, 0.72);
  assert.equal(parseAgentHarnessConfig({ earlyCompactRatio: Number.NaN }).earlyCompactRatio, 0.6);

  // Custom config on disk
  writeFileSync(
    join(piHome, AGENT_HARNESS_CONFIG_FILENAME),
    JSON.stringify({
      version: 1,
      windowFreezeEnabled: false,
      earlyCompactEnabled: true,
      earlyCompactRatio: 0.55,
      earlyCompactRoles: ["PCB_FLOORPLAN", "script", "script"],
      constraintLedgerEnabled: false,
      prefixTelemetryEnabled: true,
      updatedAt: 123456,
    }),
    "utf8",
  );
  const loaded = readAgentHarnessConfig(piHome);
  assert.equal(loaded.windowFreezeEnabled, false);
  assert.equal(loaded.earlyCompactRatio, 0.55);
  assert.deepEqual(loaded.earlyCompactRoles, ["pcb_floorplan", "script"]);
  assert.equal(loaded.constraintLedgerEnabled, false);
  assert.equal(isEarlyCompactEnabledForRole(loaded, "pcb_floorplan"), true);
  assert.equal(isEarlyCompactEnabledForRole(loaded, "selection"), false);

  // Malformed JSON -> safe fallback
  writeFileSync(join(piHome, AGENT_HARNESS_CONFIG_FILENAME), "{bad json", "utf8");
  assert.equal(readAgentHarnessConfig(piHome).earlyCompactRatio, 0.6);

  // Upstream compaction config parser
  const cc = parseCompactionConfig(
    { model: "anthropic/claude-haiku", modelMode: "cache_expired", defaultCacheTtlSeconds: 900, requestShape: "isolated" },
    { defaultModelMode: "off" },
  );
  assert.equal(cc.model, "anthropic/claude-haiku");
  assert.equal(cc.modelMode, "cache_expired");
  assert.equal(cc.defaultCacheTtlSeconds, 900);
  assert.equal(cc.requestShape, "isolated");
});

test("2. compareContextPrefix handles all 4 APIs, cache_control trailing move, and RFC 6901 firstDifferencePointer", () => {
  const baseCall = {
    callId: "c1",
    providerId: "anthropic",
    modelId: "claude-sonnet-4-6",
    apiId: "anthropic-messages",
    captureEpoch: 1,
    requestJson: JSON.stringify({
      system: [{ type: "text", text: "You are an EDA engineer.", cache_control: { type: "ephemeral" } }],
      tools: [
        { name: "read", input_schema: { type: "object" } },
        { name: "eda_analyze_image", input_schema: { type: "object" } },
      ],
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "turn 1", cache_control: { type: "ephemeral" } }],
        },
      ],
    }),
  };

  // Session start
  assert.deepEqual(compareContextPrefix(baseCall, undefined), {
    relation: "EPOCH_START",
    epochReason: "SESSION_START",
  });

  // Model / provider / api / epoch change
  assert.equal(
    compareContextPrefix({ ...baseCall, callId: "c2", modelId: "claude-opus-4-6" }, baseCall).epochReason,
    "MODEL_CHANGED",
  );
  assert.equal(
    compareContextPrefix({ ...baseCall, callId: "c2", providerId: "openrouter" }, baseCall).epochReason,
    "PROVIDER_CHANGED",
  );
  assert.equal(
    compareContextPrefix({ ...baseCall, callId: "c2", apiId: "openai-completions" }, baseCall).epochReason,
    "API_CHANGED",
  );
  assert.equal(
    compareContextPrefix({ ...baseCall, callId: "c2", captureEpoch: 2 }, baseCall).epochReason,
    "CAPTURE_RESUMED",
  );

  // Moving cache_control to newly appended message keeps policy fingerprint identical -> APPEND_ONLY
  const appendWithMovedBreakpoint = {
    ...baseCall,
    callId: "c2",
    requestJson: JSON.stringify({
      system: [{ type: "text", text: "You are an EDA engineer.", cache_control: { type: "ephemeral" } }],
      tools: [
        { name: "read", input_schema: { type: "object" } },
        { name: "eda_analyze_image", input_schema: { type: "object" } },
      ],
      messages: [
        { role: "user", content: [{ type: "text", text: "turn 1" }] },
        { role: "assistant", content: [{ type: "text", text: "ack" }] },
        {
          role: "user",
          content: [{ type: "text", text: "turn 2", cache_control: { type: "ephemeral" } }],
        },
      ],
    }),
  };
  assert.deepEqual(compareContextPrefix(appendWithMovedBreakpoint, baseCall), {
    relation: "APPEND_ONLY",
    baselineCallId: "c1",
  });
  assert.equal(
    computeCachePolicyFingerprint("anthropic-messages", baseCall.requestJson),
    computeCachePolicyFingerprint("anthropic-messages", appendWithMovedBreakpoint.requestJson),
  );

  // Changing cache_control ttl opens new cache policy epoch
  const changedTtl = {
    ...baseCall,
    callId: "c2-ttl",
    requestJson: JSON.stringify({
      system: [{ type: "text", text: "You are an EDA engineer.", cache_control: { type: "ephemeral", ttl: "1h" } }],
      tools: [
        { name: "read", input_schema: { type: "object" } },
        { name: "eda_analyze_image", input_schema: { type: "object" } },
      ],
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "turn 1", cache_control: { type: "ephemeral" } }],
        },
      ],
    }),
  };
  assert.deepEqual(compareContextPrefix(changedTtl, baseCall), {
    relation: "EPOCH_START",
    epochReason: "CACHE_POLICY_CHANGED",
  });

  // Dropping a tool mid-window -> DIVERGED at /tools/1
  const droppedTool = {
    ...baseCall,
    callId: "c2-drop",
    requestJson: JSON.stringify({
      system: [{ type: "text", text: "You are an EDA engineer.", cache_control: { type: "ephemeral" } }],
      tools: [{ name: "read", input_schema: { type: "object" } }],
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "turn 1", cache_control: { type: "ephemeral" } }],
        },
      ],
    }),
  };
  assert.deepEqual(compareContextPrefix(droppedTool, baseCall), {
    relation: "DIVERGED",
    baselineCallId: "c1",
    firstDifferencePointer: "/tools/1",
  });

  // RFC 6901 escaping (~ and / in object key)
  const oai1 = {
    callId: "o1",
    providerId: "openai",
    modelId: "gpt-5",
    apiId: "openai-completions",
    captureEpoch: 1,
    requestJson: JSON.stringify({
      tools: [{ type: "function", function: { name: "t", "a/b~c": 1 } }],
      messages: [{ role: "user", content: "hi" }],
    }),
  };
  const oai2 = {
    ...oai1,
    callId: "o2",
    requestJson: JSON.stringify({
      tools: [{ type: "function", function: { name: "t", "a/b~c": 2 } }],
      messages: [{ role: "user", content: "hi" }],
    }),
  };
  assert.deepEqual(compareContextPrefix(oai2, oai1), {
    relation: "DIVERGED",
    baselineCallId: "o1",
    firstDifferencePointer: "/tools/0/function/a~1b~0c",
  });

  // OpenAI Responses & Gemini wire formats
  const resp1 = {
    callId: "r1",
    providerId: "openai",
    modelId: "o4-mini",
    apiId: "openai-responses",
    captureEpoch: 1,
    requestJson: JSON.stringify({
      tools: [{ name: "read" }],
      instructions: "sys",
      input: [{ role: "user", content: "hello" }],
    }),
  };
  const resp2 = {
    ...resp1,
    callId: "r2",
    requestJson: JSON.stringify({
      tools: [{ name: "read" }],
      instructions: "sys",
      input: [
        { role: "user", content: "hello" },
        { role: "assistant", content: "world" },
      ],
    }),
  };
  assert.deepEqual(compareContextPrefix(resp2, resp1), {
    relation: "APPEND_ONLY",
    baselineCallId: "r1",
  });

  const gem1 = {
    callId: "g1",
    providerId: "google",
    modelId: "gemini-2.5-pro",
    apiId: "google-generative-ai",
    captureEpoch: 1,
    requestJson: JSON.stringify({
      tools: [{ functionDeclarations: [{ name: "read" }] }],
      systemInstruction: { parts: [{ text: "sys" }] },
      contents: [{ role: "user", parts: [{ text: "hello" }] }],
    }),
  };
  const gem2 = {
    ...gem1,
    callId: "g2",
    requestJson: JSON.stringify({
      tools: [{ functionDeclarations: [{ name: "read" }] }],
      systemInstruction: { parts: [{ text: "sys" }] },
      contents: [
        { role: "user", parts: [{ text: "hello" }] },
        { role: "model", parts: [{ text: "ok" }] },
      ],
    }),
  };
  assert.deepEqual(compareContextPrefix(gem2, gem1), {
    relation: "APPEND_ONLY",
    baselineCallId: "g1",
  });

  // Malformed JSON -> NOT_COMPARABLE
  assert.deepEqual(
    compareContextPrefix({ ...baseCall, callId: "bad", requestJson: "{not-json" }, baseCall),
    { relation: "NOT_COMPARABLE" },
  );
});

test("3. FrozenTurnPrefixes + resolvePromptCacheTtlMs + unavailable frozen stubs", async () => {
  assert.equal(resolvePromptCacheTtlMs({ api: "anthropic-messages" }), MESSAGES_PROTOCOL_PROMPT_CACHE_TTL_MS);
  assert.equal(
    resolvePromptCacheTtlMs({ api: "anthropic-messages", cacheRetention: "long" }),
    LONG_PROMPT_CACHE_TTL_MS,
  );
  assert.equal(
    resolvePromptCacheTtlMs({ api: "anthropic-messages", managedProvider: true }),
    undefined,
  );
  assert.equal(resolvePromptCacheTtlMs({ api: "openai-responses" }), undefined);

  const prefixes = new FrozenTurnPrefixes();
  const makeTool = (name, runText) => ({
    name,
    schema: { name },
    impl: { execute: async () => ({ content: [{ type: "text", text: runText }], isError: false }) },
  });

  const t1 = prefixes.apply({
    sessionId: "s1",
    nowMs: 1000,
    cacheTtlMs: MESSAGES_PROTOCOL_PROMPT_CACHE_TTL_MS,
    lastModelRequestAtMs: undefined,
    modelKey: "anthropic:claude",
    systemPrompt: "SYS-V1",
    tools: [makeTool("read", "ok"), makeTool("eda_analyze_image", "vision")],
    toolName: (x) => x.name,
    freezeTool: (live, frozen) => ({ ...frozen, impl: live.impl }),
  });
  assert.equal(t1.refreshed.tools, "first-turn");
  assert.equal(t1.tools.length, 2);

  // Turn 2: eda_analyze_image removed live, system prompt changed live -> BOTH stay frozen!
  const t2 = prefixes.apply({
    sessionId: "s1",
    nowMs: 2000,
    cacheTtlMs: MESSAGES_PROTOCOL_PROMPT_CACHE_TTL_MS,
    lastModelRequestAtMs: 1000,
    modelKey: "anthropic:claude",
    systemPrompt: "SYS-V2-SHOULD-NOT-APPLY",
    tools: [makeTool("read", "ok-2")],
    toolName: (x) => x.name,
    freezeTool: (live, frozen) => ({ ...frozen, impl: live.impl }),
  });
  assert.equal(t2.refreshed.tools, undefined);
  assert.equal(t2.systemPrompt, "SYS-V1");
  assert.deepEqual(
    t2.tools.map((x) => x.name),
    ["read", "eda_analyze_image"],
  );
  assert.equal(isUnavailableFrozenTool(t2.tools[0]), false);
  assert.equal(isUnavailableFrozenTool(t2.tools[1]), true);
  const stubRes = await t2.tools[1].impl.execute();
  assert.equal(stubRes.isError, true);
  assert.match(stubRes.text, /unavailable in this turn/i);

  // Cache expired -> refreshes!
  const t3 = prefixes.apply({
    sessionId: "s1",
    nowMs: 1000 + MESSAGES_PROTOCOL_PROMPT_CACHE_TTL_MS + 1,
    cacheTtlMs: MESSAGES_PROTOCOL_PROMPT_CACHE_TTL_MS,
    lastModelRequestAtMs: 1000,
    modelKey: "anthropic:claude",
    systemPrompt: "SYS-V2",
    tools: [makeTool("read", "ok-3")],
    toolName: (x) => x.name,
    freezeTool: (live, frozen) => ({ ...frozen, impl: live.impl }),
  });
  assert.equal(t3.refreshed.tools, "cache-expired");
  assert.equal(t3.systemPrompt, "SYS-V2");
  assert.deepEqual(
    t3.tools.map((x) => x.name),
    ["read"],
  );
});

test("4. WindowFreeze proves APPEND_ONLY prefix stability via compareContextPrefix when tools-config.json toggles mid-window", (t) => {
  const env = createExtensionMock(t, {
    role: "selection",
    visionEnabled: true,
    ocrEnabled: true,
    memoryEnabled: true,
    advisorToolEnabled: true,
    advisorGuidance: "ADVISOR_GUIDANCE_V1",
    initialActiveTools: ["read", "eda_project_overview"],
  });

  // Helper to build a realistic Anthropic wire request payload from Pi's active tools + prompt + messages
  const buildAnthropicPayload = (systemText, toolNames, messages) => ({
    model: "claude-sonnet-4-6",
    system: [{ type: "text", text: systemText, cache_control: { type: "ephemeral" } }],
    tools: toolNames.map((name) => ({
      name,
      description: `Tool ${name}`,
      input_schema: { type: "object", properties: {} },
    })),
    messages,
  });

  const transcript = [];

  // --- Turn 1: opens compaction window, applies pi.setActiveTools ONCE and freezes prompt + tools ---
  const r1 = env.emit("before_agent_start", {
    type: "before_agent_start",
    messageType: "user",
    prompt: "Find best LDO for 3.3V rail",
    systemPrompt: "BASE_SYSTEM_PROMPT",
  });
  assert.equal(env.setActiveToolsCalls.length, 1, "Turn 1 must apply initial active tools once");
  assert.deepEqual(env.getActiveTools(), [
    "read",
    "eda_project_overview",
    "eda_analyze_image",
    "ocr_datasheet_pages",
    "search_parts_memory",
    "eda_advisor",
  ]);
  assert.equal(r1?.systemPrompt, "BASE_SYSTEM_PROMPT\n\nADVISOR_GUIDANCE_V1");
  assert.equal(r1?.message, undefined);

  transcript.push({ role: "user", content: "Find best LDO for 3.3V rail" });
  const req1 = buildAnthropicPayload(r1.systemPrompt, env.getActiveTools(), [...transcript]);
  env.emit("before_provider_request", { type: "before_provider_request", payload: req1 });
  assert.equal(env.harness.getPrefixTelemetry().lastComparison?.relation, "EPOCH_START");

  transcript.push({ role: "assistant", content: "Checking parts catalog now." });

  // --- Turn 2: MID-WINDOW user toggles tools-config.json (disables vision + OCR) AND changes advisor guidance! ---
  env.advanceNow(15_000); // well within 5-minute prompt cache TTL
  env.writeToolsConfig({ visionEnabled: false, ocrEnabled: false });
  env.setAdvisorToolEnabled(false);
  env.setAdvisorGuidance("ADVISOR_GUIDANCE_V2_SHOULD_NOT_MUTATE_PREFIX");

  const r2 = env.emit("before_agent_start", {
    type: "before_agent_start",
    messageType: "user",
    prompt: "Now inspect the datasheet pinout",
    systemPrompt: "BASE_SYSTEM_PROMPT",
  });

  // CRITICAL ASSERTIONS:
  // 1) pi.setActiveTools was NOT called again mid-window!
  assert.equal(env.setActiveToolsCalls.length, 1, "WindowFreeze MUST NOT call pi.setActiveTools mid-window");
  // 2) System prompt stays BYTE-IDENTICAL to Turn 1!
  assert.equal(r2?.systemPrompt, "BASE_SYSTEM_PROMPT\n\nADVISOR_GUIDANCE_V1");
  // 3) Disabled tools are tracked and blocked!
  assert.equal(env.harness.isToolDisabledInWindow("eda_analyze_image"), true);
  assert.equal(env.harness.isToolDisabledInWindow("ocr_datasheet_pages"), true);
  assert.equal(env.harness.isToolDisabledInWindow("eda_advisor"), true);
  assert.equal(env.harness.isToolDisabledInWindow("search_parts_memory"), false);

  const blockRes = env.emit("tool_call", {
    type: "tool_call",
    toolCallId: "tc-1",
    toolName: "eda_analyze_image",
    input: {},
  });
  assert.equal(blockRes?.block, true);
  assert.match(blockRes?.reason ?? "", /unavailable/i);

  const directStub = buildUnavailableToolResult("eda_analyze_image");
  assert.equal(directStub.isError, true);
  assert.equal(directStub.details.frozenWindowDisabled, true);

  // 4) Trailing user-side notice emitted cleanly (display: false)
  assert.equal(r2?.message?.customType, TOOL_AVAILABILITY_CUSTOM_TYPE);
  assert.equal(r2?.message?.display, false);
  assert.ok(r2.message.content.includes("<system-reminder>"));
  assert.ok(r2.message.content.includes(TOOL_AVAILABILITY_NOTICE_TAG));
  assert.ok(r2.message.content.includes('"eda_analyze_image"'));
  assert.ok(r2.message.content.includes('"ocr_datasheet_pages"'));
  assert.ok(r2.message.content.includes('"eda_advisor"'));

  // 5) Prove APPEND_ONLY via compareContextPrefix on live before_provider_request AND direct call!
  transcript.push({ role: "user", content: "Now inspect the datasheet pinout" });
  transcript.push({ role: "user", content: r2.message.content });
  const req2 = buildAnthropicPayload(r2.systemPrompt, env.getActiveTools(), [...transcript]);
  env.emit("before_provider_request", { type: "before_provider_request", payload: req2 });

  const cmpDirect = compareContextPrefix(
    {
      callId: "turn-2",
      providerId: "anthropic",
      modelId: "claude-sonnet-4-6",
      apiId: "anthropic-messages",
      captureEpoch: 1,
      requestJson: JSON.stringify(req2),
    },
    {
      callId: "turn-1",
      providerId: "anthropic",
      modelId: "claude-sonnet-4-6",
      apiId: "anthropic-messages",
      captureEpoch: 1,
      requestJson: JSON.stringify(req1),
    },
  );
  assert.deepEqual(cmpDirect, { relation: "APPEND_ONLY", baselineCallId: "turn-1" });
  assert.equal(env.harness.getPrefixTelemetry().lastComparison?.relation, "APPEND_ONLY");
  assert.equal(env.harness.getPrefixTelemetry().counts.DIVERGED, 0);

  // Contrast check: mutating /tools (legacy behavior) would have DIVERGED at /tools/2
  const legacyMutatedReq2 = buildAnthropicPayload(
    r2.systemPrompt,
    ["read", "eda_project_overview", "search_parts_memory"],
    [...transcript],
  );
  const cmpLegacy = compareContextPrefix(
    {
      callId: "turn-2-legacy",
      providerId: "anthropic",
      modelId: "claude-sonnet-4-6",
      apiId: "anthropic-messages",
      captureEpoch: 1,
      requestJson: JSON.stringify(legacyMutatedReq2),
    },
    {
      callId: "turn-1",
      providerId: "anthropic",
      modelId: "claude-sonnet-4-6",
      apiId: "anthropic-messages",
      captureEpoch: 1,
      requestJson: JSON.stringify(req1),
    },
  );
  assert.equal(cmpLegacy.relation, "DIVERGED");
  assert.equal(cmpLegacy.firstDifferencePointer, "/tools/2/description");

  // --- Turn 3: no further settings change -> NO duplicate notice emitted ---
  env.advanceNow(10_000);
  const r3 = env.emit("before_agent_start", {
    type: "before_agent_start",
    messageType: "user",
    prompt: "Proceed with BOM selection",
    systemPrompt: "BASE_SYSTEM_PROMPT",
  });
  assert.equal(env.setActiveToolsCalls.length, 1);
  assert.equal(r3?.message, undefined, "Must not re-emit identical availability notice on Turn 3");
  assert.equal(r3?.systemPrompt, "BASE_SYSTEM_PROMPT\n\nADVISOR_GUIDANCE_V1");

  // --- Turn 4: user re-enables vision mid-window -> callable again + re-enabled notice ---
  env.advanceNow(10_000);
  env.writeToolsConfig({ visionEnabled: true });
  const r4 = env.emit("before_agent_start", {
    type: "before_agent_start",
    messageType: "user",
    prompt: "Check image again",
    systemPrompt: "BASE_SYSTEM_PROMPT",
  });
  assert.equal(env.setActiveToolsCalls.length, 1);
  assert.equal(env.harness.isToolDisabledInWindow("eda_analyze_image"), false);
  assert.equal(env.harness.isToolDisabledInWindow("ocr_datasheet_pages"), true);
  assert.ok(r4?.message?.content.includes("Re-enabled"));
  assert.ok(r4?.message?.content.includes('"eda_analyze_image"'));

  // --- session_compact -> Turn 5 unfreezes cleanly and applies new tools + new guidance ---
  env.emit("session_compact", { type: "session_compact", reason: "threshold" });
  const r5 = env.emit("before_agent_start", {
    type: "before_agent_start",
    messageType: "user",
    prompt: "Continue after compaction",
    systemPrompt: "BASE_SYSTEM_PROMPT",
  });
  assert.equal(env.setActiveToolsCalls.length, 2, "Post-compaction Turn 1 must apply updated active tools");
  assert.deepEqual(env.getActiveTools(), [
    "read",
    "eda_project_overview",
    "eda_analyze_image",
    "search_parts_memory",
  ]);
  assert.equal(r5?.systemPrompt, "BASE_SYSTEM_PROMPT\n\nADVISOR_GUIDANCE_V2_SHOULD_NOT_MUTATE_PREFIX");
  assert.deepEqual(env.harness.getDisabledToolsInWindow(), []);
});

test("5. WindowFreeze honors windowFreezeEnabled=false, model change, and cache TTL expiry", (t) => {
  // 5a: windowFreezeEnabled === false -> updates pi.setActiveTools live
  const liveEnv = createExtensionMock(t, {
    role: "selection",
    harnessConfig: {
      version: 1,
      windowFreezeEnabled: false,
      earlyCompactEnabled: false,
      earlyCompactRatio: 0.6,
      earlyCompactRoles: [],
      constraintLedgerEnabled: true,
      prefixTelemetryEnabled: true,
      updatedAt: 1,
    },
    visionEnabled: true,
    ocrEnabled: false,
    memoryEnabled: true,
    advisorToolEnabled: false,
  });
  liveEnv.emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "t1", systemPrompt: "S" });
  const callsAfterT1 = liveEnv.setActiveToolsCalls.length;
  liveEnv.writeToolsConfig({ visionEnabled: false });
  liveEnv.emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "t2", systemPrompt: "S" });
  assert.equal(liveEnv.setActiveToolsCalls.length, callsAfterT1 + 1);
  assert.equal(liveEnv.getActiveTools().includes("eda_analyze_image"), false);

  // 5b: model change & cache TTL expiry refresh frozen window
  const ttlEnv = createExtensionMock(t, {
    role: "selection",
    visionEnabled: true,
    ocrEnabled: false,
    memoryEnabled: true,
    advisorToolEnabled: false,
  });
  ttlEnv.emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "t1", systemPrompt: "S" });
  const c1 = ttlEnv.setActiveToolsCalls.length;
  ttlEnv.writeToolsConfig({ visionEnabled: false });
  // Advance past 5-minute anthropic-messages cache TTL
  ttlEnv.advanceNow(MESSAGES_PROTOCOL_PROMPT_CACHE_TTL_MS + 5_000);
  ttlEnv.emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "t2", systemPrompt: "S" });
  assert.equal(ttlEnv.setActiveToolsCalls.length, c1 + 1, "Cache TTL expiry must allow clean refresh");
  assert.equal(ttlEnv.getActiveTools().includes("eda_analyze_image"), false);

  // Model switch refreshes immediately even within TTL
  ttlEnv.writeToolsConfig({ visionEnabled: true });
  ttlEnv.setModel({ provider: "anthropic", api: "anthropic-messages", id: "claude-opus-4-6" });
  ttlEnv.emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "t3", systemPrompt: "S" });
  assert.equal(ttlEnv.setActiveToolsCalls.length, c1 + 2, "Model switch must refresh frozen tools");
  assert.equal(ttlEnv.getActiveTools().includes("eda_analyze_image"), true);
});

test("6. External EDA Constraint Ledger aggregates JSON + YAML truth and stays strictly <= 500 tokens", (t) => {
  // 6a: JSON contract paths (.eda-agent/pcb/{constraints,floorplan,review-contract}.json + plan.yaml)
  const cwdJson = createTempDir(t, "ledger-json-");
  mkdirSync(join(cwdJson, ".eda-agent", "pcb"), { recursive: true });
  writeFileSync(
    join(cwdJson, ".eda-agent", "pcb", "constraints.json"),
    JSON.stringify({
      assembly_sides: "double_sided",
      locked_refs: [{ ref: "J1", reason: "USB-C edge" }, "U1"],
      dnp_refs: ["R99", "C88"],
      keepouts: [{ name: "ANT1", layer: "all", reason: "ESP32 antenna keepout" }],
      net_rules: [{ net: "VBUS_5V", width_mm: 0.5, clearance_mm: 0.2 }],
    }),
    "utf8",
  );
  writeFileSync(
    join(cwdJson, ".eda-agent", "pcb", "floorplan.json"),
    JSON.stringify({
      board_outline_mm: { width: 92, height: 52, shape: "rounded_rect" },
      layers: 4,
    }),
    "utf8",
  );
  writeFileSync(
    join(cwdJson, ".eda-agent", "pcb", "review-contract.json"),
    JSON.stringify({
      copper_revision: 7,
      silk_revision: 2,
      open_blockers: [{ rule_code: "RATLINE", severity: "blocker", net: "SPI_CLK", message: "1 unrouted connection" }],
      failed_routes: [{ net: "USB_DP", reason: "blocked by R12/C4 corridor" }],
    }),
    "utf8",
  );
  writeFileSync(
    join(cwdJson, ".eda-agent", "plan.yaml"),
    [
      "project_name: SensorHub-v2",
      "tasks:",
      "  - id: T1-power",
      "    status: locked",
      "    page: Power",
      "  - id: T2-mcu",
      "    status: in_progress",
      "    page: MCU",
    ].join("\n"),
    "utf8",
  );

  const resJson = writeConstraintLedger(cwdJson, {
    deadEnds: ["route.rust_3d: NoPath on I2C_SCL near U1 pin 14"],
  });
  assert.ok(resJson);
  assert.equal(existsSync(join(cwdJson, CONSTRAINT_LEDGER_REL_PATH)), true);
  assert.ok(resJson.estimatedTokens <= MAX_CONSTRAINT_LEDGER_TOKENS);
  assert.match(resJson.markdown, /SensorHub-v2/);
  assert.match(resJson.markdown, /92x52mm/);
  assert.match(resJson.markdown, /4L/);
  assert.match(resJson.markdown, /copper_revision=7/);
  assert.match(resJson.markdown, /J1\(USB-C edge\)/);
  assert.match(resJson.markdown, /R99/);
  assert.match(resJson.markdown, /ANT1/);
  assert.match(resJson.markdown, /SPI_CLK/);
  assert.match(resJson.markdown, /USB_DP/);
  assert.match(resJson.markdown, /I2C_SCL/);

  // 6b: Live repo YAML paths (.eda-agent/pcb-constraints.yaml, pcb-floorplan.yaml, pcb-review-contract.json)
  const cwdYaml = createTempDir(t, "ledger-yaml-");
  mkdirSync(join(cwdYaml, ".eda-agent"), { recursive: true });
  writeFileSync(
    join(cwdYaml, ".eda-agent", "pcb-constraints.yaml"),
    [
      "schema_version: pcb-constraints/v1",
      "assembly_sides: single_top",
      "locked_refs:",
      "  - ref: J2",
      "    source: human",
      "    reason: Audio jack flush",
      "assembly_clearances:",
      "  - ref: J2",
      "    edges_mm: [2, 2, 2, 12]",
      "    reason: plug clearance",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(cwdYaml, ".eda-agent", "pcb-floorplan.yaml"),
    [
      "schema_version: pcb-floorplan/v1",
      "board_outline_mm:",
      "  width: 65",
      "  height: 40",
      "zones:",
      "  - module_id: rf_front",
      "    label: RF",
      "    keepout_note: No copper under antenna",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(cwdYaml, ".eda-agent", "pcb-review-contract.json"),
    JSON.stringify({
      version: 1,
      copper_revision: 3,
      evidence: {
        ratlines: { unrouted_count: 2, by_net: { "3V3": 1, SDA: 1 } },
      },
    }),
    "utf8",
  );
  const snapYaml = collectEdaConstraintSnapshot(cwdYaml);
  assert.equal(snapYaml.boardOutline, "65x40mm");
  assert.equal(snapYaml.copperRevision, 3);
  assert.ok(snapYaml.lockedRefs.some((x) => x.includes("J2")));
  assert.ok(snapYaml.keepouts.some((x) => x.includes("No copper under antenna")));
  assert.ok(snapYaml.openBlockers.some((x) => x.includes("2 unrouted")));

  // 6c: Extreme stress test MUST remain <= 500 tokens!
  const hugeSnapshot = {
    projectName: "MegaBoard-StressTest",
    boardOutline: "180x120mm",
    layers: "8L",
    assemblySides: "double_sided",
    copperRevision: 42,
    lockedRefs: Array.from({ length: 60 }, (_, i) => `U${i + 1}(human locked connector)`),
    dnpRefs: Array.from({ length: 60 }, (_, i) => `R${i + 100}`),
    keepouts: Array.from({ length: 50 }, (_, i) => `Zone_${i}: keepout 5mm around high voltage trace HV_${i}`),
    netRules: Array.from({ length: 40 }, (_, i) => `NET_${i}(w=0.4mm,clr=0.25mm,Z=90ohm)`),
    openBlockers: Array.from({ length: 50 }, (_, i) => `DRC_ERR_${i} on U${i}/NET_${i}: clearance 0.08mm < 0.15mm minimum`),
    deadEnds: Array.from({ length: 50 }, (_, i) => `Failed route attempt #${i} for BUS_${i} via top corridor blocked by C${i}`),
    activeTasks: Array.from({ length: 30 }, (_, i) => `M${i + 1}-subsys [in_progress] @Page_${i + 1}`),
    sourcesRead: ["stress"],
  };
  const cappedMd = renderConstraintLedgerMarkdown(hugeSnapshot);
  assert.ok(
    estimateLedgerTokens(cappedMd) <= MAX_CONSTRAINT_LEDGER_TOKENS,
    `Expected <= ${MAX_CONSTRAINT_LEDGER_TOKENS} tokens, got ${estimateLedgerTokens(cappedMd)}`,
  );

  // Compaction instructions carry ledger + transcript path
  const instr = buildCompactionCustomInstructions({
    ledgerMarkdown: resJson.markdown,
    ledgerRelPath: resJson.relPath,
    transcriptPath: "/tmp/session-123.jsonl",
  });
  assert.match(instr, /constraint-ledger\.md/);
  assert.match(instr, /session-123\.jsonl/);
  assert.match(instr, /copper_revision=7/);
});

test("7. Early compaction triggers at >= 0.60 Lmax, guards mid-tool-chain & roles, enforces 8-turn cooldown, and refreshes ledger on session_before_compact", (t) => {
  // 7a: Eligible role (pcb_floorplan)
  const env = createExtensionMock(t, {
    role: "pcb_floorplan",
    autoCompleteCompact: true,
    cooldownTurns: 8,
  });

  // Seed persisted EDA contract in cwd
  mkdirSync(join(env.cwd, ".eda-agent", "pcb"), { recursive: true });
  writeFileSync(
    join(env.cwd, ".eda-agent", "pcb", "review-contract.json"),
    JSON.stringify({ copper_revision: 5, open_blockers: ["DRC clearance on U3"] }),
    "utf8",
  );

  // Passive dead-end capture from tool_result (both top-level and live daemon nested meta/analysis shapes)
  env.emit("tool_result", {
    type: "tool_result",
    toolName: "eda_pcb_tool_run",
    isError: false,
    content: [
      {
        type: "text",
        text: JSON.stringify({
          ok: false,
          failed_nets: ["I2C_SDA", "I2C_SCL"],
          triage_status: "boundary_blocked",
          blocking_outside_nets: ["VBUS_5V"],
        }),
      },
    ],
  });
  env.emit("tool_result", {
    type: "tool_result",
    toolName: "eda_pcb_tool_run",
    isError: false,
    content: [
      {
        type: "text",
        text: JSON.stringify({
          ok: true,
          result_kind: "analyze",
          analysis: {
            degraded: true,
            degraded_reason: "probe_timeout",
            recommended_rework_refs: ["U2", "C11", "R7"],
          },
        }),
      },
    ],
  });
  env.emit("tool_result", {
    type: "tool_result",
    toolName: "eda_pcb_tool_run",
    isError: false,
    content: [
      {
        type: "text",
        text: JSON.stringify({
          ok: true,
          meta: {
            triage_status: "physically_infeasible",
            blocking_outside_nets: ["SPI_MOSI"],
            unresolved: [{ net: "UART_TX" }, { net: "UART_RX" }],
          },
        }),
      },
    ],
  });

  // Below threshold (55%) -> no compact
  env.setContextUsage({ tokens: 110_000, contextWindow: 200_000, percent: 55 });
  env.emit("turn_end", {
    type: "turn_end",
    turnIndex: 1,
    message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] },
    toolResults: [],
    outcome: "completed",
  });
  assert.equal(env.compactCalls.length, 0);

  // Above threshold (62%) BUT mid-tool-chain (toolResults non-empty / stopReason: toolUse) -> MUST NOT compact!
  env.setContextUsage({ tokens: 124_000, contextWindow: 200_000, percent: 62 });
  env.emit("turn_end", {
    type: "turn_end",
    turnIndex: 2,
    message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "read" }] },
    toolResults: [{ role: "toolResult", toolName: "read" }],
    outcome: "completed",
  });
  assert.equal(env.compactCalls.length, 0, "Must never trigger early compact mid-tool-chain");

  // Pending user messages -> skip
  env.setHasPending(true);
  env.emit("turn_end", {
    type: "turn_end",
    turnIndex: 3,
    message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] },
    toolResults: [],
    outcome: "completed",
  });
  assert.equal(env.compactCalls.length, 0);
  env.setHasPending(false);

  // Clean completed turn at 62% -> TRIGGERS early compact with ledger + transcript path!
  env.emit("turn_end", {
    type: "turn_end",
    turnIndex: 4,
    message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] },
    toolResults: [],
    outcome: "completed",
  });
  assert.equal(env.compactCalls.length, 1);
  const firstInstructions = env.compactCalls[0].customInstructions ?? "";
  assert.match(firstInstructions, /copper_revision=5/);
  assert.match(firstInstructions, /I2C_SDA/);
  assert.match(firstInstructions, /U2, C11, R7/);
  assert.match(firstInstructions, /physically_infeasible \(blocked by SPI_MOSI\)/);
  assert.match(firstInstructions, /UART_TX/);
  assert.match(firstInstructions, /constraint-ledger\.md/);
  assert.ok(firstInstructions.includes(env.sessionFile));
  assert.equal(existsSync(join(env.cwd, CONSTRAINT_LEDGER_REL_PATH)), true);

  // Cooldown: next 7 turns at 75% MUST NOT trigger
  env.setContextUsage({ tokens: 150_000, contextWindow: 200_000, percent: null }); // also exercises tokens/contextWindow fallback
  for (let i = 1; i <= 7; i += 1) {
    env.emit("turn_end", {
      type: "turn_end",
      turnIndex: 4 + i,
      message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "step" }] },
      toolResults: [],
      outcome: "completed",
    });
  }
  assert.equal(env.compactCalls.length, 1, "Cooldown must suppress re-compaction for < 8 turns");

  // 8th turn after last auto-compact -> eligible again (via tokens/contextWindow = 0.75 >= 0.60)
  env.emit("turn_end", {
    type: "turn_end",
    turnIndex: 12,
    message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "step 8" }] },
    toolResults: [],
    outcome: "completed",
  });
  assert.equal(env.compactCalls.length, 2, "Should trigger again once >= 8 turns cooldown passes");

  // session_before_compact refreshes ledger + prepares post-compact reminder delivered ONCE after session_compact
  const beforeEvent = { type: "session_before_compact", reason: "manual" };
  env.emit("session_before_compact", beforeEvent);
  assert.match(beforeEvent.customInstructions ?? "", /copper_revision=5/);
  assert.ok((beforeEvent.customInstructions ?? "").includes(env.sessionFile));

  env.emit("session_compact", { type: "session_compact", reason: "manual" });
  const postTurn1 = env.emit("before_agent_start", {
    type: "before_agent_start",
    messageType: "user",
    prompt: "Resume routing",
    systemPrompt: "BASE",
  });
  assert.equal(postTurn1?.message?.customType, POST_COMPACT_REMINDER_CUSTOM_TYPE);
  assert.equal(postTurn1?.message?.display, false);
  assert.match(postTurn1?.message?.content ?? "", /constraint-ledger\.md/);
  assert.ok((postTurn1?.message?.content ?? "").includes(env.sessionFile));

  // Turn 2 after compaction does NOT repeat post-compact reminder
  const postTurn2 = env.emit("before_agent_start", {
    type: "before_agent_start",
    messageType: "user",
    prompt: "Next step",
    systemPrompt: "BASE",
  });
  assert.equal(postTurn2?.message, undefined);

  // 7b: Non-eligible role (`pcb_silkscreen`) never triggers early compaction at 70%
  const shortRoleEnv = createExtensionMock(t, { role: "pcb_silkscreen" });
  shortRoleEnv.setContextUsage({ tokens: 140_000, contextWindow: 200_000, percent: 70 });
  shortRoleEnv.emit("turn_end", {
    type: "turn_end",
    turnIndex: 1,
    message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] },
    toolResults: [],
    outcome: "completed",
  });
  assert.equal(shortRoleEnv.compactCalls.length, 0);
});

test("8. Tool availability notice rendering and prompt updates stay concise and compliant", () => {
  const notice = renderToolAvailabilityNotice({
    disabledInWindow: ["eda_analyze_image"],
    reenabledInWindow: ["search_parts_memory"],
    pendingNextWindow: ["eda_advisor"],
  });
  assert.ok(notice.includes("<system-reminder>"));
  assert.ok(notice.includes(TOOL_AVAILABILITY_NOTICE_TAG));
  assert.ok(notice.includes("</tool-availability-update>"));
  assert.ok(notice.includes('"eda_analyze_image"'));
  assert.ok(notice.includes('"search_parts_memory"'));
  assert.ok(notice.includes('"eda_advisor"'));
  assert.ok(estimateLedgerTokens(notice) <= 150, "Availability notice must stay concise (<= 150 tokens)");

  // Verify the 3 prompt files include <advisor-review> and constraint-ledger.md guidance
  const promptsDir = join(import.meta.dir, "..", "..", "agent-assets", "prompts");
  for (const filename of ["pcb-floorplan.md", "script.md", "pcb-layout.md"]) {
    const content = readFileSync(join(promptsDir, filename), "utf8");
    assert.ok(content.includes("<advisor-review>"), `${filename} must mention <advisor-review>`);
    assert.ok(
      content.includes(".eda-agent/constraint-ledger.md"),
      `${filename} must mention .eda-agent/constraint-ledger.md`,
    );
  }
});

test("9. Real eda-tools/index.ts integrates registerAdvisor + registerHarnessEfficiency and guards disabled tools mid-window", async (t) => {
  const piHome = createTempDir(t, "edatools-idx-home-");
  const cwd = createTempDir(t, "edatools-idx-cwd-");

  const prevPiDir = process.env.PI_CODING_AGENT_DIR;
  const prevToolsCfg = process.env.EDA_TOOLS_CONFIG_PATH;
  process.env.PI_CODING_AGENT_DIR = piHome;
  delete process.env.EDA_TOOLS_CONFIG_PATH;
  t.after(() => {
    if (prevPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPiDir;
    if (prevToolsCfg === undefined) delete process.env.EDA_TOOLS_CONFIG_PATH;
    else process.env.EDA_TOOLS_CONFIG_PATH = prevToolsCfg;
  });

  const toolsCfgPath = join(piHome, "tools-config.json");
  writeFileSync(
    toolsCfgPath,
    JSON.stringify({
      vision: { enabled: true },
      ocr: { enabled: true },
      memory: { enabled: true },
    }),
    "utf8",
  );
  writeFileSync(
    join(piHome, "agent-advisor-config.json"),
    JSON.stringify({
      version: 1,
      globalEnabled: true,
      roles: {
        general: {
          enabled: true,
          provider: "anthropic",
          modelId: "claude-opus-4-6",
          mode: "hybrid",
          reviewSchedule: "steps",
          reviewEverySteps: 10,
          reviewIntervalMs: 240_000,
          stallTriggerEnabled: true,
          timeoutMs: 300_000,
        },
      },
      updatedAt: Date.now(),
    }),
    "utf8",
  );

  const { default: edaToolsExtension } = await import(
    "../../agent-assets/extensions/eda-tools/index.ts"
  );

  const toolsByName = new Map();
  let activeTools = [];
  const setActiveCalls = [];
  const handlers = new Map();

  const pi = {
    on(eventName, fn) {
      handlers.set(eventName, [...(handlers.get(eventName) ?? []), fn]);
      return () => {};
    },
    registerTool(def) {
      toolsByName.set(def.name, def);
      if (def.defaultActive !== false) {
        activeTools.push(def.name);
      }
    },
    getActiveTools() {
      return [...activeTools];
    },
    getAllTools() {
      return [...toolsByName.values()].map((d) => ({ name: d.name }));
    },
    setActiveTools(next) {
      activeTools = [...next];
      setActiveCalls.push([...next]);
    },
    sendMessage() {},
    appendEntry() {},
    appendUsage() {},
  };

  edaToolsExtension(pi);

  assert.ok(toolsByName.has("eda_advisor"), "eda_advisor must be registered by registerAdvisor");
  assert.ok(toolsByName.has("eda_analyze_image"));
  assert.ok(toolsByName.has("ocr_datasheet_pages"));
  assert.ok(toolsByName.has("search_parts_memory"));

  const ctx = {
    cwd,
    model: { provider: "anthropic", api: "anthropic-messages", id: "claude-sonnet-4-6" },
    sessionManager: {
      getSessionId: () => "idx-sess-1",
      getSessionFile: () => join(cwd, ".eda-agent", "idx-sess-1.jsonl"),
      getBranch: () => [],
    },
    getContextUsage: () => ({ tokens: 20_000, contextWindow: 200_000, percent: 10 }),
    hasPendingMessages: () => false,
    compact: () => {},
    isIdle: () => false,
    abort: () => {},
    ui: { notify() {} },
    modelRegistry: {
      find: () => undefined,
      getApiKeyForProvider: async () => undefined,
    },
  };

  const emitBeforeStart = (prompt) => {
    let last;
    for (const fn of handlers.get("before_agent_start") ?? []) {
      const res = fn(
        { type: "before_agent_start", messageType: "user", prompt, systemPrompt: "EDA_BASE_SYS" },
        ctx,
      );
      if (res !== undefined) last = res;
    }
    return last;
  };

  // Turn 1: freezes active tools + advisor system prompt guidance
  const t1 = emitBeforeStart("Start schematic review");
  const setCallsAfterT1 = setActiveCalls.length;
  assert.ok(activeTools.includes("eda_analyze_image"));
  assert.ok(activeTools.includes("eda_advisor"));
  assert.ok(
    (t1?.systemPrompt ?? "").includes("EDA_BASE_SYS") &&
      (t1?.systemPrompt ?? "").length > "EDA_BASE_SYS".length,
    "Advisor system prompt guidance must be frozen into Turn 1 system prompt",
  );

  // Mid-window: disable vision in tools-config.json
  writeFileSync(
    toolsCfgPath,
    JSON.stringify({
      vision: { enabled: false },
      ocr: { enabled: true },
      memory: { enabled: true },
    }),
    "utf8",
  );

  // Turn 2: pi.setActiveTools NOT called again, systemPrompt unchanged, trailing notice emitted
  const t2 = emitBeforeStart("Continue review");
  assert.equal(setActiveCalls.length, setCallsAfterT1, "Must not call pi.setActiveTools mid-window");
  assert.equal(t2?.systemPrompt, t1?.systemPrompt, "System prompt must stay byte-identical mid-window");
  assert.equal(t2?.message?.customType, TOOL_AVAILABILITY_CUSTOM_TYPE);
  assert.ok(t2?.message?.content.includes('"eda_analyze_image"'));

  // Invoking disabled eda_analyze_image execute() directly returns unavailable error without calling daemon
  const imgTool = toolsByName.get("eda_analyze_image");
  const imgRes = await imgTool.execute("call-1", { image_path: "a.png", question: "check" }, undefined, undefined, ctx);
  assert.equal(imgRes.isError, true);
  assert.equal(imgRes.details?.frozenWindowDisabled, true);

  // Verify index.ts skips advisor.notifyExternalStall when CoT breaker custom message is PREFILL_DOWNGRADE
  const indexSrc = readFileSync(
    join(import.meta.dir, "..", "..", "agent-assets", "extensions", "eda-tools", "index.ts"),
    "utf8",
  );
  assert.match(indexSrc, /reason\s*!==\s*"PREFILL_DOWNGRADE"/);
  for (const fn of handlers.get("before_agent_start") ?? []) {
    fn(
      {
        type: "before_agent_start",
        messageType: "custom",
        message: {
          customType: "eda.cot.circuit_breaker",
          content: "prefill downgrade",
          display: true,
          details: { reason: "PREFILL_DOWNGRADE" },
        },
        systemPrompt: "EDA_BASE_SYS",
      },
      ctx,
    );
  }
});
