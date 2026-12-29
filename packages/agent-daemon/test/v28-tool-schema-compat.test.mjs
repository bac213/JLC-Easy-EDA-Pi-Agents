import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import edaToolsExtension from '../../agent-assets/extensions/eda-tools/index.ts';
import { buildEdaPcbConstraintsParams } from '../../agent-assets/extensions/eda-tools/handlers/pcbFloorplan.ts';
import * as cot from '../../agent-assets/extensions/eda-tools/cotGuard.ts';

function scanDisallowedJsonSchema(node, path, hits) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      scanDisallowedJsonSchema(node[i], `${path}[${i}]`, hits);
    }
    return;
  }
  if (Array.isArray(node.items)) {
    hits.push(`${path}.items must be a schema object, not Draft-7 tuple array`);
  }
  if ('additionalItems' in node) {
    hits.push(`${path}.additionalItems (Draft-7 tuple) rejected by MiniMax/strict Anthropic gateways`);
  }
  if ('prefixItems' in node) {
    hits.push(`${path}.prefixItems rejected by Draft-7 tool-schema gateways`);
  }
  for (const [k, v] of Object.entries(node)) {
    scanDisallowedJsonSchema(v, `${path}.${k}`, hits);
  }
}

test('1. All eda-tools schemas avoid Draft-7 tuple items/additionalItems (MiniMax 400/2013 compat)', () => {
  const registered = [];
  const mockPi = {
    on() {},
    registerTool(tool) {
      registered.push(tool);
    },
    registerCommand() {},
    sendMessage() {},
  };
  edaToolsExtension(mockPi);
  assert.ok(registered.length >= 40, `expected >=40 tools, got ${registered.length}`);

  const violations = [];
  for (const tool of registered) {
    const schema = tool.parameters;
    assert.equal(schema?.type, 'object', `${tool.name} root schema must be object`);
    for (const rootForbidden of ['anyOf', 'oneOf', 'allOf']) {
      if (rootForbidden in schema) {
        violations.push(`${tool.name}: root ${rootForbidden} not allowed`);
      }
    }
    scanDisallowedJsonSchema(schema, tool.name, violations);
  }

  // Also explicitly verify full-write eda_pcb_constraints schema
  const fullConstraints = buildEdaPcbConstraintsParams(true, true);
  scanDisallowedJsonSchema(fullConstraints, 'eda_pcb_constraints(full)', violations);
  const edgesSchema = fullConstraints.properties.assembly_clearances.anyOf[0].items.properties.edges_mm;
  assert.equal(edgesSchema.type, 'array');
  assert.equal(edgesSchema.items?.type, 'number');
  assert.equal(edgesSchema.minItems, 4);
  assert.equal(edgesSchema.maxItems, 4);

  assert.deepEqual(violations, [], `Found provider-incompatible tool schemas:\n${violations.join('\n')}`);
});

test('2. cotGuard rolls back runtime_400_downgrade cache poisoning when non-prefill retry also fails 400', async () => {
  const piHome = mkdtempSync(join(tmpdir(), 'eda-cot-rollback-'));
  try {
    const model = {
      id: 'DeepSeek-Flash',
      provider: 'minimax-cn-coding-plan',
      api: 'anthropic-messages',
      baseUrl: 'https://api.minimax.cn/anthropic',
      reasoning: true,
    };
    const cacheKey = cot.buildPrefillCacheKey(model, true);
    const now = Date.now();
    const initialEntry = {
      key: cacheKey,
      provider: model.provider,
      api: model.api,
      modelId: model.id,
      thinkingEnabled: true,
      status: 'supported_reasoning',
      reason: 'probe_ok',
      probedAt: now - 1000,
      expiresAt: now + 86400 * 1000,
    };
    writeFileSync(
      join(piHome, 'agent-cot-config.json'),
      JSON.stringify({ version: 1, circuitBreakerEnabled: true, roles: { pcb_floorplan: 'prefill' }, updatedAt: now }),
      'utf8',
    );
    writeFileSync(
      join(piHome, 'cot-prefill-cache.json'),
      JSON.stringify({ version: 1, entries: { [cacheKey]: initialEntry } }),
      'utf8',
    );

    const events = new Map();
    const sentMessages = [];
    const pi = {
      on(name, handler) {
        const list = events.get(name) ?? [];
        list.push(handler);
        events.set(name, list);
      },
      sendMessage(message, options) {
        sentMessages.push({ message, options });
      },
    };
    const ctx = {
      model,
      thinkingLevel: 'high',
      abort() {},
      isIdle: () => false,
    };
    const emit = (name, ev) => {
      let last;
      for (const fn of events.get(name) ?? []) {
        const r = fn(ev, ctx);
        if (r !== undefined) last = r;
      }
      return last;
    };

    cot.registerCotGuard(pi, {
      role: 'pcb_floorplan',
      piHomeDir: piHome,
      rerunDelayMs: 5,
    });

    const basePayload = {
      model: model.id,
      messages: [{ role: 'user', content: [{ type: 'text', text: '继续' }] }],
    };

    // Turn 1: sends prefill because cache says supported_reasoning
    const turn1 = emit('before_provider_request', { payload: structuredClone(basePayload) });
    assert.equal(turn1.messages.at(-1).role, 'assistant');

    // Fails with unrelated 400 (2013) -> temporarily downgrades and triggers 1 retry without prefill
    const errMsg = '400 {"type":"error","error":{"type":"invalid_request_error","message":"invalid params, 400 (2013)"}}';
    emit('after_provider_response', { status: 400, headers: {} });
    emit('message_end', { message: { role: 'assistant', stopReason: 'error', errorMessage: errMsg } });
    emit('agent_end', { messages: [{ role: 'assistant', stopReason: 'error', errorMessage: errMsg }] });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sentMessages.length, 1);

    // Turn 2 (downgraded retry without prefill): ends with user
    const turn2 = emit('before_provider_request', { payload: structuredClone(basePayload) });
    assert.equal(turn2.messages.at(-1).role, 'user');

    // STILL fails with the same 400 (2013) -> proves prefill was innocent -> restores supported_reasoning!
    emit('after_provider_response', { status: 400, headers: {} });
    emit('message_end', { message: { role: 'assistant', stopReason: 'error', errorMessage: errMsg } });
    emit('agent_end', { messages: [{ role: 'assistant', stopReason: 'error', errorMessage: errMsg }] });

    const finalCache = JSON.parse(readFileSync(join(piHome, 'cot-prefill-cache.json'), 'utf8'));
    assert.equal(finalCache.entries[cacheKey].status, 'supported_reasoning');
    assert.equal(finalCache.entries[cacheKey].reason, 'probe_ok');
  } finally {
    rmSync(piHome, { recursive: true, force: true });
  }
});
