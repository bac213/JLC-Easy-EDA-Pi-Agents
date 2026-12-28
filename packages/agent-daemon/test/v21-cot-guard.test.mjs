import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const load = async (name) => {
  const m = await import('../../agent-assets/extensions/eda-tools/' + name + '.ts');
  return m.default ?? m;
};

const cot = await load('cotGuard');
await load('schBlocks');
const { registerSchScript } = await load('schScriptAgent');

function createHarness(t, opts = {}) {
  const piHome = mkdtempSync(join(tmpdir(), 'cot-guard-home-'));
  t.after(() => rmSync(piHome, { recursive: true, force: true }));
  if (opts.config) {
    writeFileSync(join(piHome, 'agent-cot-config.json'), JSON.stringify(opts.config, null, 2), 'utf8');
  }
  if (opts.prefillCache) {
    writeFileSync(join(piHome, 'cot-prefill-cache.json'), JSON.stringify(opts.prefillCache, null, 2), 'utf8');
  }

  const events = new Map();
  const sentMessages = [];
  const entries = [];
  const pi = {
    on(name, fn) {
      events.set(name, [...(events.get(name) ?? []), fn]);
      return () => {};
    },
    appendEntry(customType, data) {
      entries.push({ type: 'custom', customType, data });
    },
    sendMessage(message, options) {
      sentMessages.push({ message, options });
    },
  };

  function emit(name, event = {}, ctx = {}) {
    let last;
    const baseCtx = {
      cwd: piHome,
      signal: undefined,
      isIdle: () => false,
      abort: () => {},
      ui: { notify() {} },
      sessionManager: { getBranch: () => entries },
      modelRegistry: { getApiKeyForProvider: async () => 'test-key' },
      ...ctx,
    };
    for (const fn of events.get(name) ?? []) {
      const res = fn(event, baseCtx);
      if (res !== undefined) last = res;
    }
    return last;
  }

  function emitBeforeProviderRequest(payload, ctx = {}) {
    let current = payload;
    const baseCtx = {
      cwd: piHome,
      signal: undefined,
      isIdle: () => false,
      abort: () => {},
      ui: { notify() {} },
      sessionManager: { getBranch: () => entries },
      modelRegistry: { getApiKeyForProvider: async () => 'test-key' },
      ...ctx,
    };
    for (const fn of events.get('before_provider_request') ?? []) {
      const res = fn({ type: 'before_provider_request', payload: current }, baseCtx);
      if (res !== undefined) current = res;
    }
    return current;
  }

  const guard = cot.registerCotGuard(pi, {
    role: opts.role ?? 'script',
    taskId: opts.taskId ?? 'T9-sensor-board',
    moduleId: opts.moduleId,
    pageName: opts.pageName,
    piHomeDir: piHome,
    rerunDelayMs: opts.rerunDelayMs ?? 10,
    maxAutoRecover: opts.maxAutoRecover ?? 2,
    softWarnTokens: opts.softWarnTokens ?? 16000,
    now: opts.now,
    probeFetcher: opts.probeFetcher,
    getScriptTelemetry: opts.getScriptTelemetry,
  });

  return { piHome, pi, guard, emit, emitBeforeProviderRequest, sentMessages, entries };
}

test('1. estimateThinkingTokens matches calibrated weights, has zero streaming drift, and crosses 32k accurately', (t) => {
  // Exact bucket weights: CJK=0.65, ASCII alnum=0.345, punct/whitespace=0.35
  const pureCjk = '测试原理图布线规划'.repeat(100); // 900 CJK chars -> 585
  assert.equal(cot.estimateThinkingTokens(pureCjk), 585);

  const pureAscii = 'abcd1234EF'.repeat(100); // 1000 ASCII alnum -> 345
  assert.equal(cot.estimateThinkingTokens(pureAscii), 345);

  const purePunct = ' ,.;:()[]{}\n'.repeat(100); // 1200 punct/space -> 420
  assert.equal(cot.estimateThinkingTokens(purePunct), 420);

  // Mixed English + Chinese + coordinates representative of real reasoning streams
  const mixedChunk = 'Wait: move R14(610,700) to (650,700) 避开 VDD_SYS 电源符交叉;\n';
  const below32k = mixedChunk.repeat(1500);
  const above32k = mixedChunk.repeat(1600);
  const belowTokens = cot.estimateThinkingTokens(below32k);
  const aboveTokens = cot.estimateThinkingTokens(above32k);
  assert.ok(belowTokens > 30000 && belowTokens < 32768, `Expected just below 32768, got ${belowTokens}`);
  assert.ok(aboveTokens >= 32768, `Expected >= 32768, got ${aboveTokens}`);

  // Incremental float accumulation over small chunks matches bulk estimate with zero drift
  let acc = 0;
  for (let i = 0; i < above32k.length; i += 7) {
    acc += cot.estimateThinkingTokensFloat(above32k.slice(i, i + 7));
  }
  assert.equal(Math.round(acc), aboveTokens);

  // Verify default 32768 threshold triggers ONLY once crossing 32768 tokens
  const h = createHarness(t, { role: 'script' });
  let aborts = 0;
  h.emit('message_update', { assistantMessageEvent: { type: 'thinking_start' } }, { abort: () => aborts++ });
  h.emit('message_update', { assistantMessageEvent: { type: 'thinking_delta', delta: below32k } }, { abort: () => aborts++ });
  assert.equal(aborts, 0, 'Must not abort before reaching 32768 tokens');
  h.emit('message_update', { assistantMessageEvent: { type: 'thinking_delta', delta: mixedChunk.repeat(100) } }, { abort: () => aborts++ });
  assert.equal(aborts, 1, 'Must abort immediately upon crossing 32768 tokens');

  // Verify streaming regex matches unclosed <cot_plan> blocks
  cot.COT_PLAN_STREAM_RE.lastIndex = 0;
  const sm = cot.COT_PLAN_STREAM_RE.exec('前缀\n<cot_plan>\n├── [现场锚点]: 进行中');
  assert.ok(sm && sm[1].includes('[现场锚点]'));
});

test('2. Dynamic variables, all 5 sys briefing states, all roles, unified <cot_plan> tag, zero hardcoding', () => {
  const states = [
    'CIRCUIT_BREAKER_32K',
    'STALL_TIMEOUT',
    'REWORK_GATED',
    'SOFT_WARN_16K',
    'NORMAL_ACTIVE',
  ];
  const roles = [
    'script',
    'pcb_layout',
    'pcb_review',
    'selection',
    'audit',
    'orchestrator',
    'pcb_floorplan',
    'general',
  ];

  // Dynamic telemetry with completely custom refs (3 parts: IC9, C42, R17)
  const fullTelemetry = {
    role: 'script',
    roleLabel: cot.getRoleLabel('script'),
    taskLabel: 'M7-power-stage',
    blockLabel: 'Block 3/5',
    partCount: 3,
    refsPreview: 'IC9, C42, R17',
    phase: 'sandbox',
    issueCount: 2,
    issuesSummary: '竖排电源符 VDD_3V3@(420,510)；引脚 R17.1 出线即拐弯',
    attemptCount: 2,
    prevCotTokens: 33120,
    prevElapsedSec: 95,
    recoverAttempt: 1,
    maxRecover: 2,
    stallSec: 90,
    unroutedCount: 4,
    drcCount: 1,
    routingHints: '加大左侧通道 0.3mm',
    pendingParts: 'L1, D3',
    activeSubsessions: 'S3-power',
    pendingTasks: 'M8-io',
  };

  for (const state of states) {
    const briefing = cot.buildSysBriefing(state, fullTelemetry);
    assert.ok(briefing.includes('M7-power-stage'), `state=${state} should include taskLabel`);
    assert.ok(briefing.includes('Block 3/5'), `state=${state} should include blockLabel`);
    assert.ok(!briefing.includes('8 颗'), `state=${state} must never hardcode "8 颗"`);
    assert.ok(!briefing.includes('undefined'), `state=${state} must not contain undefined`);
    assert.ok(!briefing.includes('NaN'), `state=${state} must not contain NaN`);
  }

  for (const role of roles) {
    for (const state of states) {
      const anchor = cot.buildTailAnchor(state, {
        ...fullTelemetry,
        role,
        roleLabel: cot.getRoleLabel(role),
      });
      const combined = `${anchor.sys}\n${anchor.assistant}\n${anchor.user}`;
      // Strictly unified <cot_plan> tag, zero legacy tags
      assert.match(anchor.assistant, /<cot_plan>[\s\S]+<\/cot_plan>/);
      assert.equal(/<example_cot/i.test(combined), false, `role=${role} state=${state} leaked <example_cot>`);
      assert.equal(/<recover_cot/i.test(combined), false, `role=${role} state=${state} leaked <recover_cot>`);
      assert.equal(combined.includes('8 颗'), false, `role=${role} state=${state} hardcoded "8 颗"`);
      assert.equal(/\bU2\b|\bU3\b|\bQ2\b/.test(combined), false, `role=${role} state=${state} leaked fictional ref`);
      assert.equal(combined.includes('undefined'), false, `role=${role} state=${state} leaked undefined`);

      // Verify closed regex extracts plan cleanly
      cot.COT_PLAN_CLOSED_RE.lastIndex = 0;
      const m = cot.COT_PLAN_CLOSED_RE.exec(anchor.assistant);
      assert.ok(m && m[1].includes('├──'), `role=${role} state=${state} should contain tree skeleton in <cot_plan>`);
    }
  }

  // Graceful degradation when optional fields are omitted
  const minimalAnchor = cot.buildTailAnchor('NORMAL_ACTIVE', {
    role: 'script',
    roleLabel: cot.getRoleLabel('script'),
  });
  const minimalText = `${minimalAnchor.sys}\n${minimalAnchor.assistant}`;
  assert.equal(minimalText.includes('undefined'), false);
  assert.equal(minimalText.includes('（）'), false);
  assert.equal(minimalText.includes('8 颗'), false);
});

test('3. Wire-protocol compliance across openai-completions (tool & user tails), anthropic-messages, openai-responses, and google-generative-ai', () => {
  const anchor = cot.buildTailAnchor('REWORK_GATED', {
    role: 'script',
    roleLabel: cot.getRoleLabel('script'),
    taskLabel: 'T4',
    blockLabel: 'Block 1/2',
    partCount: 4,
    refsPreview: 'IC1, C1, R1, R2',
    phase: 'sandbox',
    issueCount: 1,
    issuesSummary: '视觉碰撞: R1 贴近 IC1',
    attemptCount: 2,
  });

  // 3A. openai-completions with trailing `tool` message
  const oaiToolPayload = {
    model: 'deepseek-v4.1-flash',
    max_tokens: 65536,
    messages: [
      { role: 'system', content: 'STATIC_SYS_PROMPT' },
      { role: 'user', content: 'draw block 1' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'eda_sch_place', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'tc1', content: '{"ok":true,"clean":false}' },
    ],
  };
  const oaiModel = { id: 'deepseek-v4.1-flash', provider: 'opencode-go', api: 'openai-completions', reasoning: true };
  const oaiToolOut = cot.injectTailAnchorIntoPayload(oaiToolPayload, oaiModel, anchor);
  assert.equal(oaiToolOut.messages.length, 7);
  // Prefix messages 0..3 untouched by reference (KV cache preserved!)
  for (let i = 0; i < 4; i++) {
    assert.strictEqual(oaiToolOut.messages[i], oaiToolPayload.messages[i]);
  }
  assert.deepEqual(
    oaiToolOut.messages.slice(4).map((m) => m.role),
    ['system', 'assistant', 'user'],
  );
  assert.equal(oaiToolOut.messages[5].reasoning_content, '');
  assert.match(oaiToolOut.messages[5].content, /<cot_plan>/);

  // 3B. openai-completions with trailing `user` message (e.g. circuit-breaker rerun)
  const oaiUserPayload = {
    model: 'deepseek-v4.1-flash',
    messages: [
      { role: 'system', content: 'STATIC_SYS_PROMPT' },
      { role: 'user', content: '先画电源块' },
      { role: 'assistant', content: '好的' },
      { role: 'user', content: '触发 32k 思考熔断，自动重跑。' },
    ],
  };
  const oaiUserOut = cot.injectTailAnchorIntoPayload(oaiUserPayload, oaiModel, anchor);
  assert.deepEqual(
    oaiUserOut.messages.map((m) => m.role),
    ['system', 'user', 'assistant', 'system', 'assistant', 'user'],
  );
  // Prior 3 messages untouched
  for (let i = 0; i < 3; i++) {
    assert.strictEqual(oaiUserOut.messages[i], oaiUserPayload.messages[i]);
  }
  // Original trailing user text preserved AND merged with ③ confirmation
  assert.ok(oaiUserOut.messages[5].content.includes('触发 32k 思考熔断'));
  assert.ok(oaiUserOut.messages[5].content.includes(anchor.user));

  // 3C. openai-completions active script block max_tokens cap (16384 ceiling, never raises lower user setting)
  const capped = cot.capScriptMaxTokensPayload({ max_tokens: 65536 }, oaiModel, 'script', true);
  assert.equal(capped.max_tokens, 16384);
  assert.equal(cot.capScriptMaxTokensPayload({ max_tokens: 4096 }, oaiModel, 'script', true), undefined);
  assert.equal(cot.capScriptMaxTokensPayload({ max_tokens: 65536 }, oaiModel, 'script', false), undefined);

  // 3D. anthropic-messages with trailing `tool_result` user message (zero consecutive user, zero mid-stream system)
  const anthPayload = {
    model: 'claude-sonnet',
    system: 'STATIC_SYS',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'start' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'eda_sch_place', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: '{"clean":false}' }] },
    ],
  };
  const anthModel = { id: 'claude-sonnet', provider: 'anthropic', api: 'anthropic-messages', reasoning: true };
  const anthOut = cot.injectTailAnchorIntoPayload(anthPayload, anthModel, anchor);
  assert.deepEqual(
    anthOut.messages.map((m) => m.role),
    ['user', 'assistant', 'user', 'assistant', 'user'],
  );
  // Ensure NO two consecutive `user` roles and NO `system` inside messages[]
  for (let i = 0; i < anthOut.messages.length; i++) {
    assert.notEqual(anthOut.messages[i].role, 'system');
    if (i > 0 && anthOut.messages[i].role === 'user') {
      assert.notEqual(anthOut.messages[i - 1].role, 'user', 'Anthropic must never have consecutive user messages');
    }
  }
  // tool_result preserved and <system-status> merged into that same user message
  assert.equal(anthOut.messages[2].content[0].type, 'tool_result');
  assert.equal(anthOut.messages[2].content[1].type, 'text');
  assert.match(anthOut.messages[2].content[1].text, /^<system-status>[\s\S]+<\/system-status>$/);
  assert.strictEqual(anthOut.messages[0], anthPayload.messages[0]);
  assert.strictEqual(anthOut.messages[1], anthPayload.messages[1]);

  // Verify plain string user tail in anthropic-messages also merges cleanly without consecutive user turns
  const anthStrOut = cot.injectTailAnchorIntoPayload(
    { messages: [{ role: 'user', content: '检查当前页' }] },
    anthModel,
    anchor,
  );
  assert.deepEqual(anthStrOut.messages.map((m) => m.role), ['user', 'assistant', 'user']);
  assert.equal(anthStrOut.messages[0].content[0].text, '检查当前页');
  assert.match(anthStrOut.messages[0].content[1].text, /^<system-status>[\s\S]+<\/system-status>$/);

  // 3E. openai-responses (`input[]`)
  const respModel = { id: 'gpt-5', provider: 'openai', api: 'openai-responses', reasoning: true };
  const respOut = cot.injectTailAnchorIntoPayload(
    { input: [{ role: 'user', content: [{ type: 'input_text', text: 'go' }] }] },
    respModel,
    anchor,
  );
  assert.deepEqual(respOut.input.map((i) => i.role), ['developer', 'assistant', 'user']);

  // 3F. google-generative-ai (`contents[]`)
  const gemModel = { id: 'gemini-2.5-pro', provider: 'google', api: 'google-generative-ai', reasoning: true };
  const gemOut = cot.injectTailAnchorIntoPayload(
    { contents: [{ role: 'user', parts: [{ text: 'go' }] }] },
    gemModel,
    anchor,
  );
  assert.deepEqual(gemOut.contents.map((c) => c.role), ['user', 'model', 'user']);
  assert.match(gemOut.contents[0].parts[1].text, /<system-status>/);
});

test('4. Gated mode: 0 injection on smooth runs, precise triggers on clean=false / >16k / PCB NoPath / rework; off mode keeps 32k breaker active', async (t) => {
  const model = { id: 'deepseek-v4.1-flash', provider: 'opencode-go', api: 'openai-completions', reasoning: true };
  const basePayload = {
    max_tokens: 32768,
    messages: [
      { role: 'system', content: 'SYS' },
      { role: 'user', content: 'start' },
      { role: 'assistant', content: '', tool_calls: [{ id: '1', type: 'function', function: { name: 'eda_sch_place', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: '1', content: '{"ok":true,"clean":true}' },
    ],
  };

  // 4A. Smooth run in default `gated` mode for `script` role -> ZERO injection!
  let scriptTel = {
    blockLabel: 'Block 1/3',
    blockId: 1,
    totalBlocks: 3,
    partCount: 5,
    refsPreview: 'IC1, C1, C2, R1, R2',
    phase: 'sandbox',
    issueCount: 0,
    issuesSummary: '',
    attemptCount: 1,
    scopeKey: 'script:p1:block:1',
    lastSandboxClean: true,
    hasReworkSignal: false,
  };
  const h = createHarness(t, {
    role: 'script',
    getScriptTelemetry: () => scriptTel,
  });
  h.emit('tool_result', {
    toolName: 'eda_sch_place',
    isError: false,
    content: [{ type: 'text', text: JSON.stringify({ ok: true, clean: true, issues: [] }) }],
  });
  const smoothOut = h.emitBeforeProviderRequest(basePayload, { model, thinkingLevel: 'high' });
  // No tail anchor injected (still 4 messages), while active block max_tokens cap applies
  assert.equal(smoothOut.messages.length, 4);
  assert.equal(smoothOut.max_tokens, 16384);

  // 4B. Sandbox returns clean: false -> REWORK_GATED fires!
  scriptTel = {
    ...scriptTel,
    issueCount: 1,
    issuesSummary: '引脚 IC1.3 出线拐弯',
    lastSandboxClean: false,
    hasReworkSignal: true,
  };
  h.emit('tool_result', {
    toolName: 'eda_sch_place',
    isError: false,
    content: [{ type: 'text', text: JSON.stringify({ ok: true, clean: false, issues: ['引脚 IC1.3 出线拐弯'] }) }],
  });
  const reworkOut = h.emitBeforeProviderRequest(basePayload, { model, thinkingLevel: 'high' });
  assert.equal(reworkOut.messages.length, 7);
  assert.match(reworkOut.messages[4].content, /返工收敛/);
  assert.match(reworkOut.messages[4].content, /IC1, C1, C2, R1, R2/);

  // 4C. Clean again, but previous turn usage.reasoning > 16k -> SOFT_WARN_16K fires!
  scriptTel = {
    ...scriptTel,
    blockId: 2,
    blockLabel: 'Block 2/3',
    scopeKey: 'script:p1:block:2',
    issueCount: 0,
    issuesSummary: '',
    attemptCount: 1,
    lastSandboxClean: true,
    hasReworkSignal: false,
  };
  h.emit('message_end', {
    message: { role: 'assistant', stopReason: 'toolUse', usage: { reasoning: 18500, output: 19000 }, durationMs: 42000 },
  });
  const softOut = h.emitBeforeProviderRequest(basePayload, { model, thinkingLevel: 'high' });
  assert.equal(softOut.messages.length, 7);
  assert.match(softOut.messages[4].content, /思考节奏预警/);
  assert.match(softOut.messages[4].content, /18,500/);

  // 4D. PCB role (`pcb_review`) triggers on NoPath / micro_judge defects
  const pcb = createHarness(t, { role: 'pcb_review', moduleId: 'M4_rf' });
  const pcbSmooth = pcb.emitBeforeProviderRequest(basePayload, { model, thinkingLevel: 'high' });
  assert.equal(pcbSmooth.messages.length, 4); // gated smooth -> 0 injection
  pcb.emit('tool_result', {
    toolName: 'eda_pcb_route',
    isError: false,
    content: [{ type: 'text', text: JSON.stringify({ ok: false, unrouted_count: 2, error: 'NoPath on RF_IN' }) }],
  });
  const pcbRework = pcb.emitBeforeProviderRequest(basePayload, { model, thinkingLevel: 'high' });
  assert.equal(pcbRework.messages.length, 7);
  assert.match(pcbRework.messages[4].content, /返工收敛/);
  assert.match(pcbRework.messages[5].content, /未连通=2/);

  // 4E. `off` mode: NO normal injection even with clean=false, BUT global circuitBreakerEnabled=true STILL trips at 32k!
  const offH = createHarness(t, {
    role: 'script',
    config: {
      version: 1,
      circuitBreakerEnabled: true,
      circuitBreakerMaxTokens: 200,
      roles: { script: 'off' },
      updatedAt: Date.now(),
    },
  });
  offH.emit('tool_result', {
    toolName: 'eda_sch_place',
    isError: false,
    content: [{ type: 'text', text: JSON.stringify({ ok: true, clean: false, issues: ['overlap'] }) }],
  });
  const offNoInject = offH.emitBeforeProviderRequest(basePayload, { model, thinkingLevel: 'high' });
  assert.equal(offNoInject.messages.length, 4, 'off mode must not inject regular tail anchor');

  let abortedCount = 0;
  offH.emit('message_update', { assistantMessageEvent: { type: 'thinking_start' } }, { abort: () => abortedCount++ });
  offH.emit('message_update', { assistantMessageEvent: { type: 'thinking_delta', delta: '自旋思考中'.repeat(100) } }, { abort: () => abortedCount++ });
  assert.equal(abortedCount, 1, 'off mode must still trigger 32k circuit breaker when circuitBreakerEnabled=true');

  // 4F. When circuitBreakerEnabled=false, 32k breaker does NOT abort
  const disabledBreaker = createHarness(t, {
    role: 'script',
    config: {
      version: 1,
      circuitBreakerEnabled: false,
      circuitBreakerMaxTokens: 50,
      roles: { script: 'off' },
      updatedAt: Date.now(),
    },
  });
  let disabledAborts = 0;
  disabledBreaker.emit('message_update', { assistantMessageEvent: { type: 'thinking_start' } }, { abort: () => disabledAborts++ });
  disabledBreaker.emit('message_update', { assistantMessageEvent: { type: 'thinking_delta', delta: '自旋思考中'.repeat(100) } }, { abort: () => disabledAborts++ });
  assert.equal(disabledAborts, 0, 'circuitBreakerEnabled=false must disable 32k breaker');

  // 4G. `always` mode mounts NORMAL_ACTIVE on active turns without mutating prior history;
  // consecutive 2 identical write/verify tool calls trigger REWORK_GATED in `gated` mode
  const alwaysH = createHarness(t, {
    role: 'selection',
    config: {
      version: 1,
      circuitBreakerEnabled: true,
      roles: { selection: 'always' },
      updatedAt: Date.now(),
    },
  });
  const alwaysOut = alwaysH.emitBeforeProviderRequest(basePayload, { model, thinkingLevel: 'low' });
  assert.equal(alwaysOut.messages.length, 7);
  assert.match(alwaysOut.messages[4].content, /当前进度/);
  for (let i = 0; i < 4; i++) assert.strictEqual(alwaysOut.messages[i], basePayload.messages[i]);

  const repeatH = createHarness(t, { role: 'script' });
  repeatH.emit('tool_result', {
    toolName: 'eda_sch_edit',
    isError: false,
    content: [{ type: 'text', text: JSON.stringify({ ok: true }) }],
  });
  assert.equal(repeatH.emitBeforeProviderRequest(basePayload, { model }).messages.length, 4);
  repeatH.emit('tool_result', {
    toolName: 'eda_sch_edit',
    isError: false,
    content: [{ type: 'text', text: JSON.stringify({ ok: true }) }],
  });
  const repeatOut = repeatH.emitBeforeProviderRequest(basePayload, { model });
  assert.equal(repeatOut.messages.length, 7);
  assert.match(repeatOut.messages[4].content, /返工收敛/);

  // 4H. EDA_COT_MAX_TOKENS env override takes precedence over config file
  const prevEnvMax = process.env.EDA_COT_MAX_TOKENS;
  process.env.EDA_COT_MAX_TOKENS = '80';
  try {
    const eff = cot.resolveEffectiveCotConfig('script', offH.piHome);
    assert.equal(eff.circuitBreakerMaxTokens, 80);
  } finally {
    if (prevEnvMax === undefined) delete process.env.EDA_COT_MAX_TOKENS;
    else process.env.EDA_COT_MAX_TOKENS = prevEnvMax;
  }
});

test('5. 32k circuit-breaker state machine: auto abort -> context tail collapse -> auto rerun (max 2) -> safe pause; plus stall timeout & schScriptAgent telemetry integration', async (t) => {
  const model = { id: 'deepseek-v4.1-flash', provider: 'opencode-go', api: 'openai-completions', reasoning: true };

  // Wire real schScriptAgent alongside cotGuard to verify getActiveTelemetry() integration
  const workDir = mkdtempSync(join(tmpdir(), 'cot-sch-int-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));
  const modDir = join(workDir, '.eda-agent', 'modules', 'T7');
  mkdirSync(modDir, { recursive: true });
  writeFileSync(join(modDir, 'circuit.yaml'), JSON.stringify({
    task_id: 'T7',
    components: [{ ref: 'IC5', lcsc: 'C1' }, { ref: 'C9', lcsc: 'C2' }],
    ports: [],
    nets: { GND: ['IC5.1', 'C9.2'], VCC: ['IC5.2', 'C9.1'] },
  }));

  const scriptPi = { on() {}, appendEntry() {} };
  const scriptApi = registerSchScript(
    scriptPi,
    async (url) => {
      if (url.endsWith('/place')) {
        return {
          ok: true,
          preview_only: true,
          draft_plan: {
            micro_blocks: [{ logical_block_id: 1, refs: ['IC5', 'C9'] }],
            wiring_guide: { power_flags: [{ net: 'GND' }, { net: 'VCC' }] },
          },
        };
      }
      if (url.endsWith('/block-sandbox')) {
        return { ok: true, clean: false, issues: ['倒置电源符 VCC@(300,400)'] };
      }
      return { ok: true };
    },
    'P1',
    'uuid-1',
    'T7',
    { managedByCotGuard: true },
  );

  await scriptApi.place({ preview_only: true }, { cwd: workDir, page: 'P1' });
  await scriptApi.place({ block_action: 'sandbox', block_id: 1 }, { cwd: workDir, page: 'P1' });
  const tel = scriptApi.getActiveTelemetry();
  assert.equal(tel.blockLabel, 'Block 1/1');
  assert.equal(tel.partCount, 2);
  assert.equal(tel.refsPreview, 'IC5, C9');
  assert.equal(tel.issueCount, 1);
  assert.equal(tel.attemptCount, 1);
  assert.match(tel.issuesSummary, /倒置电源符/);

  const h = createHarness(t, {
    role: 'script',
    taskId: 'T7',
    rerunDelayMs: 10,
    config: {
      version: 1,
      circuitBreakerEnabled: true,
      circuitBreakerMaxTokens: 250,
      stallTimeoutMs: 60000,
      hardTimeoutMs: 120000,
      roles: { script: 'gated' },
      updatedAt: Date.now(),
    },
    getScriptTelemetry: () => scriptApi.getActiveTelemetry(),
  });

  const spinText = 'Wait let me try rotation 90 and check wire overlap again. '.repeat(20); // ~390 tokens > 250
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  let aborts = 0;

  const runSpinTurn = async () => {
    h.emit('message_update', { assistantMessageEvent: { type: 'thinking_start' } }, { abort: () => aborts++ });
    h.emit('message_update', { assistantMessageEvent: { type: 'thinking_delta', delta: spinText } }, { abort: () => aborts++ });
    h.emit('message_end', { message: { role: 'assistant', stopReason: 'aborted', content: [{ type: 'thinking', thinking: spinText }] } });
    h.emit('agent_end', { messages: [{ role: 'assistant', stopReason: 'aborted' }] });
    await wait(30);
  };

  // Attempt 1: auto abort + auto rerun #1
  await runSpinTurn();
  assert.equal(aborts, 1);
  assert.equal(h.sentMessages.length, 1);
  assert.equal(h.sentMessages[0].message.customType, 'eda.cot.circuit_breaker');
  assert.equal(h.sentMessages[0].message.details.autoRerun, true);
  assert.equal(h.sentMessages[0].message.details.attempt, 1);
  assert.equal(h.sentMessages[0].options.triggerTurn, true);

  // Verify `context` hook drops the aborted assistant fragment right before the breaker message,
  // while preserving earlier history object references untouched!
  const hist0 = { role: 'user', content: 'draw block 1' };
  const hist1 = { role: 'assistant', content: [{ type: 'text', text: 'working' }], stopReason: 'toolUse' };
  const abortedSpin = { role: 'assistant', content: [{ type: 'thinking', thinking: spinText }], stopReason: 'aborted' };
  const breakerMsg = { role: 'custom', customType: 'eda.cot.circuit_breaker', content: h.sentMessages[0].message.content };
  const ctxRes = h.emit('context', { messages: [hist0, hist1, abortedSpin, breakerMsg] });
  assert.ok(ctxRes && Array.isArray(ctxRes.messages));
  assert.equal(ctxRes.messages.length, 3);
  assert.strictEqual(ctxRes.messages[0], hist0);
  assert.strictEqual(ctxRes.messages[1], hist1);
  assert.strictEqual(ctxRes.messages[2], breakerMsg);

  // Verify rerun payload injects CIRCUIT_BREAKER_32K dynamic recovery anchor with live telemetry (IC5, C9)
  const rerunPayload = h.emitBeforeProviderRequest(
    { messages: [{ role: 'system', content: 'SYS' }, { role: 'user', content: breakerMsg.content }] },
    { model, thinkingLevel: 'high' },
  );
  assert.deepEqual(rerunPayload.messages.map((m) => m.role), ['system', 'system', 'assistant', 'user']);
  assert.match(rerunPayload.messages[1].content, /32k 思考熔断/);
  assert.match(rerunPayload.messages[1].content, /IC5, C9/);
  assert.match(rerunPayload.messages[2].content, /<cot_plan>[\s\S]+<\/cot_plan>/);

  // Attempt 2: auto rerun #2
  await runSpinTurn();
  assert.equal(aborts, 2);
  assert.equal(h.sentMessages.length, 2);
  assert.equal(h.sentMessages[1].message.details.attempt, 2);
  assert.equal(h.sentMessages[1].message.details.autoRerun, true);
  assert.equal(h.sentMessages[1].options.triggerTurn, true);

  // Attempt 3: hit ceiling (2) -> safe pause card, triggerTurn: false (zero infinite loop!)
  await runSpinTurn();
  assert.equal(aborts, 3);
  assert.equal(h.sentMessages.length, 3);
  assert.equal(h.sentMessages[2].message.details.autoRerun, false);
  assert.equal(h.sentMessages[2].options.triggerTurn, false);
  assert.match(h.sentMessages[2].message.content, /已安全暂停/);

  // Verify stall timeout triggers STALL_TIMEOUT & toolcall_start disarms cleanly
  const stallH = createHarness(t, {
    role: 'script',
    rerunDelayMs: 10,
    config: {
      version: 1,
      circuitBreakerEnabled: true,
      circuitBreakerMaxTokens: 32768,
      stallTimeoutMs: 25,
      hardTimeoutMs: 5000,
      roles: { script: 'gated' },
      updatedAt: Date.now(),
    },
  });
  let stallAborts = 0;
  stallH.emit('message_update', { assistantMessageEvent: { type: 'thinking_start' } }, { abort: () => stallAborts++ });
  stallH.emit('message_update', { assistantMessageEvent: { type: 'toolcall_start' } }, { abort: () => stallAborts++ });
  await wait(45);
  assert.equal(stallAborts, 0, 'toolcall_start must disarm stall timer');

  stallH.emit('message_update', { assistantMessageEvent: { type: 'thinking_start' } }, { abort: () => stallAborts++ });
  await wait(45);
  assert.equal(stallAborts, 1, 'silent thinking stream exceeding stallTimeoutMs must abort');
  stallH.emit('agent_end', { messages: [{ role: 'assistant', stopReason: 'aborted' }] });
  await wait(25);
  assert.equal(stallH.sentMessages[0].message.details.reason, 'STALL_TIMEOUT');
  assert.equal(stallH.sentMessages[0].options.triggerTurn, true);
});

test('6. Prefill static blacklist, non-blocking lazy probe cache persistence, and runtime 400 auto-downgrade', async (t) => {
  // 6A. Static blacklist checks
  assert.equal(cot.isStaticPrefillUnsupported({ provider: 'openai', api: 'openai-responses', id: 'gpt-5' }, true).unsupported, true);
  assert.equal(cot.isStaticPrefillUnsupported({ provider: 'google', api: 'google-generative-ai', id: 'gemini-2.5-pro' }, false).unsupported, true);
  assert.equal(cot.isStaticPrefillUnsupported({ provider: 'google-vertex', api: 'google-vertex', id: 'gemini-2.5-pro' }, false).unsupported, true);
  assert.equal(cot.isStaticPrefillUnsupported({ provider: 'amazon-bedrock', api: 'bedrock-converse-stream', id: 'claude' }, false).unsupported, true);
  assert.equal(cot.isStaticPrefillUnsupported({ provider: 'anthropic', api: 'anthropic-messages', id: 'claude-sonnet', baseUrl: 'https://api.anthropic.com' }, true).unsupported, true);
  // Allowed candidates:
  assert.equal(cot.isStaticPrefillUnsupported({ provider: 'anthropic', api: 'anthropic-messages', id: 'claude-sonnet', baseUrl: 'https://api.anthropic.com' }, false).unsupported, false);
  assert.equal(cot.isStaticPrefillUnsupported({ provider: 'opencode-go', api: 'openai-completions', id: 'deepseek-v4.1-flash', baseUrl: 'https://example.invalid/v1' }, true).unsupported, false);

  // 6B. Non-blocking lazy probe in `prefill` mode -> writes cache -> 2nd turn uses prefill -> runtime 400 auto-downgrades!
  const probeCalls = [];
  let resolveProbe;
  const probeDone = new Promise((r) => { resolveProbe = r; });

  const mockFetcher = async (url, init) => {
    probeCalls.push({ url, body: JSON.parse(init.body) });
    resolveProbe();
    return new Response(
      JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'k', reasoning_content: '' } }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const model = {
    id: 'deepseek-v4.1-flash',
    provider: 'opencode-go',
    api: 'openai-completions',
    baseUrl: 'https://proxy.example.invalid/v1',
    reasoning: true,
  };

  const h = createHarness(t, {
    role: 'script',
    rerunDelayMs: 10,
    probeFetcher: mockFetcher,
    config: {
      version: 1,
      circuitBreakerEnabled: true,
      roles: { script: 'prefill' },
      updatedAt: Date.now(),
    },
  });

  const basePayload = {
    messages: [
      { role: 'system', content: 'SYS' },
      { role: 'user', content: 'begin' },
    ],
  };

  // Turn 1: cache miss -> does NOT block, sends pure Layer 2 (no trailing assistant prefill), kicks off background probe
  const turn1 = h.emitBeforeProviderRequest(basePayload, { model, thinkingLevel: 'high' });
  assert.equal(turn1.messages.at(-1).role, 'user', 'First uncached request must not append prefill synchronously');

  await probeDone;
  // Wait a tick for cache file flush
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(probeCalls.length, 1);
  assert.equal(probeCalls[0].body.max_tokens, 1);

  const cacheFile = join(h.piHome, 'cot-prefill-cache.json');
  assert.equal(existsSync(cacheFile), true);
  const savedCache = JSON.parse(readFileSync(cacheFile, 'utf8'));
  const cacheKey = cot.buildPrefillCacheKey(model, true);
  assert.equal(savedCache.entries[cacheKey].status, 'supported_reasoning');
  assert.ok(savedCache.entries[cacheKey].expiresAt > Date.now() + 6 * 86400 * 1000);

  // Turn 2: cache hit -> appends short <cot_plan> assistant prefill at the very end!
  const turn2 = h.emitBeforeProviderRequest(basePayload, { model, thinkingLevel: 'high' });
  assert.equal(turn2.messages.at(-1).role, 'assistant');
  assert.match(turn2.messages.at(-1).content, /^<cot_plan>/);

  // Provider returns 400 rejecting assistant prefill -> immediately persists `unsupported` and schedules 1 downgrade retry!
  h.emit('after_provider_response', { status: 400, headers: {} });
  h.emit('message_end', {
    message: {
      role: 'assistant',
      stopReason: 'error',
      errorMessage: '400 Bad Request: final message must be user role, assistant prefill unsupported',
    },
  });
  h.emit('agent_end', {
    messages: [{ role: 'assistant', stopReason: 'error', errorMessage: '400 Bad Request' }],
  });
  await new Promise((r) => setTimeout(r, 25));

  const downgradedCache = JSON.parse(readFileSync(cacheFile, 'utf8'));
  assert.equal(downgradedCache.entries[cacheKey].status, 'unsupported');
  assert.equal(downgradedCache.entries[cacheKey].reason, 'runtime_400_downgrade');
  assert.equal(h.sentMessages.length, 1);
  assert.equal(h.sentMessages[0].message.details.reason, 'PREFILL_DOWNGRADE');
  assert.equal(h.sentMessages[0].options.triggerTurn, true);

  // Turn 3 (downgraded retry): sees `unsupported` in cache -> falls back cleanly to pure Layer 2 (ends with `user`)!
  const turn3 = h.emitBeforeProviderRequest(basePayload, { model, thinkingLevel: 'high' });
  assert.equal(turn3.messages.at(-1).role, 'user', 'Downgraded request must end with user (pure Layer 2)');
});

test('7. Script-driven live scenario detection tailors <cot_plan> precisely per real tool receipt across roles', (t) => {
  const model = { id: 'deepseek-v4.1-flash', provider: 'opencode-go', api: 'openai-completions', reasoning: true };
  const payload = {
    model: 'deepseek-v4.1-flash',
    messages: [
      { role: 'system', content: 'STATIC_SYS' },
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 't', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: '{}' },
    ],
  };

  // 7A. script: cross_block_missing -> fast switch to place+connect (no 90° crossing fluff)
  const sAnchor = cot.buildTailAnchor('REWORK_GATED', {
    role: 'script',
    roleLabel: 'SCH 脚本施工',
    blockLabel: 'Block 3/4',
    partCount: 5,
    issuesSummary: 'nets(LSE_IN): 未找到端点 "U2.3"',
    issueCount: 1,
    blockedBySandbox: true,
  });
  assert.equal(
    cot.detectLiveScenario('script', { role: 'script', roleLabel: 'SCH 脚本施工', issuesSummary: '未找到端点 "U2.3"', issueCount: 1, blockedBySandbox: true }),
    'script:cross_block_missing',
  );
  assert.match(sAnchor.assistant, /block_action="place"/);
  assert.match(sAnchor.assistant, /<cot_plan>/);

  // 7B. script: sheet_uninitialized -> stop update_page retries
  const sheetAnchor = cot.buildTailAnchor('REWORK_GATED', {
    role: 'script',
    roleLabel: 'SCH 脚本施工',
    sheetUninitialized: true,
    issuesSummary: '当前图页的明细表定义尚未就绪',
    issueCount: 1,
  });
  assert.match(sheetAnchor.assistant, /停掉一切 update_page 重试/);

  // 7C. pcb_review stays strictly read-only on unrouted ratlines (rejects micro-ops back to pcb_floorplan)
  const pcbRev = createHarness(t, { role: 'pcb_review', taskId: 'B1' });
  pcbRev.emit('tool_result', {
    toolName: 'eda_pcb_overview',
    isError: false,
    content: [{ type: 'text', text: JSON.stringify({ ok: true, copper_layers: 2 }) }],
  });
  pcbRev.emit('tool_result', {
    toolName: 'eda_pcb_patch',
    isError: false,
    content: [{ type: 'text', text: JSON.stringify({ ok: true, unroutedCount: 7, byNet: { GND: 7, VDD_5V: 0, SCL: 0 } }) }],
  });
  const revOut = pcbRev.emitBeforeProviderRequest(payload, { model });
  assert.equal(revOut.messages.length, 7);
  assert.match(revOut.messages[5].content, /严禁自己改线挪件/);
  assert.match(revOut.messages[5].content, /打回给 pcb_floorplan/);

  // 7C2. pcb_floorplan: 2-layer board with non-GND=0 & GND>0 -> direct pour.gnd_plane({ layers: [2] })
  const pcbFp = createHarness(t, {
    role: 'pcb_floorplan',
    taskId: 'B1',
    config: { version: 1, circuitBreakerEnabled: true, roles: { pcb_floorplan: 'gated' }, updatedAt: Date.now() },
  });
  pcbFp.emit('tool_result', {
    toolName: 'eda_pcb_overview',
    isError: false,
    content: [{ type: 'text', text: JSON.stringify({ ok: true, copper_layers: 2 }) }],
  });
  pcbFp.emit('tool_result', {
    toolName: 'eda_pcb_patch',
    isError: false,
    content: [{ type: 'text', text: JSON.stringify({ ok: true, unroutedCount: 7, byNet: { GND: 7, VDD_5V: 0, SCL: 0 } }) }],
  });
  const prOut = pcbFp.emitBeforeProviderRequest(payload, { model });
  assert.equal(prOut.messages.length, 7);
  assert.match(prOut.messages[5].content, /pour\.gnd_plane\(\{ layers: \[2\] \}, apply=true\)/);
  assert.match(prOut.messages[5].content, /只剩 7 条 GND 飞线/);

  // 7D. pcb_floorplan: zeroLengthByNet -> prior-via order fix
  pcbFp.emit('tool_result', {
    toolName: 'eda_pcb_patch',
    isError: false,
    content: [{ type: 'text', text: JSON.stringify({ ok: true, unroutedCount: 2, byNet: { START_OUT: 2 }, zeroLengthByNet: { START_OUT: 2 } }) }],
  });
  const zlOut = pcbFp.emitBeforeProviderRequest(payload, { model });
  assert.match(zlOut.messages[5].content, /零长度飞线/);
  assert.match(zlOut.messages[5].content, /START_OUT/);

  // 7E. pcb_layout: 2 consecutive preview_route timeouts -> 2-strike stop guidance
  const pcbLay = createHarness(t, { role: 'pcb_layout', moduleId: 'M2_mcu' });
  for (let i = 0; i < 2; i++) {
    pcbLay.emit('tool_result', {
      toolName: 'eda_pcb_block_build',
      isError: false,
      content: [{ type: 'text', text: JSON.stringify({ ok: true, block_id: 'M2_mcu', intra_block_collisions: 0, preview_route: { status: 'timeout' } }) }],
    });
  }
  const plOut = pcbLay.emitBeforeProviderRequest(payload, { model });
  assert.equal(plOut.messages.length, 7);
  assert.match(plOut.messages[5].content, /连续 2 次超时/);
  assert.match(plOut.messages[5].content, /止损红线/);

  // 7F. selection: verify_failed & audit: zero_hard_blockers
  const selAnchor = cot.buildTailAnchor('REWORK_GATED', {
    role: 'selection',
    roleLabel: '物料选型',
    verifyStatus: 'FAIL',
    issueCount: 1,
    issuesSummary: 'LDO dropout 超限',
  });
  assert.match(selAnchor.assistant, /电气验算刚报了 FAIL/);

  const audAnchor = cot.buildTailAnchor('NORMAL_ACTIVE', {
    role: 'audit',
    roleLabel: '原理图终审',
    auditHardBlockerCount: 0,
    lastToolName: 'eda_sch_audit',
  });
  assert.match(audAnchor.assistant, /0 电气错误、0 蓝图硬伤/);
});
