import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const load = async (name) => {
  const m = await import('../../agent-assets/extensions/eda-tools/' + name + '.ts');
  return m.default ?? m;
};
const blocks = await load('schBlocks');
const { registerSchScript, scriptPayload } = await load('schScriptAgent');

const blueprint = {
  task_id: 'T1',
  components: ['U1', 'C1', 'R1'].map(ref => ({ ref, lcsc: 'C123' })),
  ports: [{ name: 'SENSE', dir: 'out' }],
  nets: {
    GND: ['U1.1', 'C1.2'],
    MID: ['U1.3', 'C1.3'],
    VSYS: ['U1.2', 'C1.1', 'R1.1'],
    SENSE: ['R1.2'],
  },
};
const preview = {
  ok: true, preview_only: true, page: 'P1',
  draft_plan: {
    micro_blocks: [
      { logical_block_id: 1, refs: ['U1'] }, { logical_block_id: 1, refs: ['C1'] },
      { logical_block_id: 2, refs: ['R1'] },
    ],
    wiring_guide: { power_flags: [{ net: 'GND' }, { net: 'VSYS' }] },
  },
};
const previewInput = { preview_only: true, direct_nets: ['VSYS'] };
const place = { block_action: 'place', block_id: 1 };
const status = { block_action: 'status' };
const ground = {
  nets: [{ net: 'MID', pins: ['U1.3', 'C1.3'] }],
  flags: [{ net: 'GND', pins: ['U1.1', 'C1.2'] }, { net: 'VSYS', pins: ['U1.2', 'C1.1'] }],
};

function live(refs = ['U1','C1','R1']) {
  const byRef = {
    U1: ['GND', 'VSYS', '$1N7'], C1: ['VSYS', 'GND', '$1N7'], R1: ['VSYS', 'SENSE'],
  };
  return {
    ok: true, netlist_source: 'schematic',
    physical: { uuid: 'uuid', name: 'P1', refs,
      groups: { 'U1.3': 0, 'C1.3': 0, 'U1.1': 1, 'C1.2': 2, 'U1.2': 3, 'C1.1': 4, 'R1.1': 5, 'R1.2': 6 } },
    components: refs.map(designator => ({ designator, page: 'P1',
      pins: byRef[designator].map((net, i) => ({ pin: String(i + 1), net })) })),
  };
}

function fixture(t, timeout = '120000') {
  const cwd = mkdtempSync(join(tmpdir(), 'script-blocks-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const dir = join(cwd, '.eda-agent', 'modules', 'T1');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'circuit.yaml');
  writeFileSync(file, JSON.stringify(blueprint));
  const history = [], calls = [], replies = [], events = new Map();
  const pi = {
    on(name, fn) { events.set(name, [...events.get(name) ?? [], fn]); },
    appendEntry(customType, data) { history.push({ type: 'custom', customType, data }); },
  };
  function emit(name, event = {}, ctx = {}) {
    for (const fn of events.get(name) ?? []) fn(event, { sessionManager: { getBranch: () => history }, ...ctx });
  }
  const post = async (url, body) => {
    calls.push({ url, body });
    if (replies.length) return replies.shift();
    if (url.endsWith('/netlist')) return live(body.designators);
    if (url.endsWith('/edit')) return { ok: true };
    if (body.preview_only) return structuredClone(preview);
    if (url.endsWith('/place')) return { ok: true, placed: body.components };
    if (url.endsWith('/connect')) return { ok: true, created: { wires: 1, flags: 1 } };
    throw Error('Unexpected request ' + url);
  };
  const env = process.env.EDA_SCH_THINK_TIMEOUT_MS;
  process.env.EDA_SCH_THINK_TIMEOUT_MS = timeout;
  const api = registerSchScript(pi, post, 'P1', 'uuid', 'T1');
  if (env === undefined) delete process.env.EDA_SCH_THINK_TIMEOUT_MS;
  else process.env.EDA_SCH_THINK_TIMEOUT_MS = env;
  const ctx = { cwd, page: 'P1' };
  return { api, history, calls, replies, emit, ctx, file };
}

test('script uses locked data, auto-decouples cross-module direct_nets, coalesces a tail and only advances on real writes', async t => {
  const { api, ctx, calls, replies } = fixture(t);
  const first = await api.place(previewInput, ctx);
  assert.deepEqual(first.block.refs, ['U1', 'C1']);
  assert.equal(first.block.total, 2);
  assert.deepEqual(first.block.deferred_nets, []);
  assert.deepEqual(first.block.auto_decoupled_cross_block_nets, ['VSYS']);
  assert.equal(calls[0].body.draft_nets.length, 4);
  assert.equal((await api.place({ components: [{ ref: 'R1' }] }, ctx)).ok, false);
  assert.equal((await api.place({ components: [{ ref: 'U1', lcsc: 'COTHER' }] }, ctx)).ok, false);
  assert.equal((await api.place({ ...place, block_id: 2 }, ctx)).ok, false);
  assert.equal((await api.connect(ground, ctx)).ok, false);
  assert.equal(calls.length, 1);
  const placed = await api.place(place, { ...ctx, page: 'uuid' });
  assert.equal(placed.block.phase, 'connect');
  assert.deepEqual(placed.block.wiring.map(w => w.pins), [['U1.1'], ['C1.2'], ['U1.3', 'C1.3'], ['U1.2'], ['C1.1']]);
  assert.ok(api.incomplete());
  assert.equal((await api.connect({ wires: [{ from: 'U1.2', to: 'R1.1' }] }, ctx)).ok, false);
  assert.equal((await api.connect({ flags: [{ net: 'VBAT', pin: 'U1.1' }] }, ctx)).ok, false);
  assert.equal((await api.place(place, ctx)).ok, false);
  replies.push({ ok: true, created: { wires: 0 } }, { ok: false, error: 'offline' });
  assert.equal((await api.connect(ground, ctx)).block.block_id, 1);
  assert.equal((await api.connect(ground, ctx)).block.phase, 'review');
  // Lost response: the fresh netlist can confirm the write without replaying it.
  assert.equal((await api.place(review1, ctx)).block.block_id, 2);
  assert.equal(calls.at(-1).url, '/api/eda/inspect/netlist');
  assert.equal((await api.place(place, ctx)).ok, false);
  const next = await api.place({ ...place, block_id: 2 }, ctx);
  assert.deepEqual(next.block.wiring.map(w => [w.net, w.kind, w.dir]), [['VSYS', 'flags', undefined], ['SENSE', 'ports', 'OUT']]);
  const wired = await api.connect({ flags: [{ net: 'VSYS', pins: ['R1.1'] }] }, ctx);
  assert.deepEqual(wired.block.wiring.map(w => w.net), ['SENSE']);
  const done = await api.connect({ ports: [{ net: 'SENSE', pin: 'R1.2', dir: 'OUT' }] }, ctx);
  assert.equal(done.block.phase, 'verify');
  assert.equal(api.incomplete(), undefined);
});

test('partial placement, branch restoration, blueprint change and alert review avoid blind replay', async t => {
  const { api, ctx, history, calls, replies, emit, file } = fixture(t);
  await api.place(previewInput, ctx);
  replies.push({ ok: true, placed: [{ ref: 'U1' }], errors: ['C1 collision'] });
  assert.deepEqual((await api.place(place, ctx)).block.remaining, ['C1']);
  emit('session_shutdown');
  const shutStatus = await api.place(status, ctx);
  assert.equal(shutStatus.ok, true);
  assert.equal(shutStatus.has_plan, false);
  assert.equal(shutStatus.block.phase, 'none');
  emit('session_start');
  replies.push({ ok: true, page: { name: 'P1' }, parts: [{ designator: 'U1' }] });
  assert.deepEqual((await api.place(status, ctx)).block.remaining, ['C1']);
  const original = JSON.stringify(blueprint);
  writeFileSync(file, original + '\n');
  assert.equal((await api.place(place, ctx)).ok, false);
  assert.equal(calls.length, 3);
  writeFileSync(file, original);
  await api.place(place, ctx);
  assert.deepEqual(calls.at(-1).body.components.map(p => p.ref), ['C1']);
  replies.push({ ok: true, created: { flags: 1 }, errors: ['partial'] });
  assert.equal((await api.connect(ground, ctx)).block.phase, 'review');
  const review = { block_action: 'reviewed', block_id: 1 };
  replies.push({ ok: true, components: [] });
  assert.equal((await api.place(review, ctx)).block.phase, 'review');
  replies.push({ ok: true, created: { flags: 2 }, draft_judge: { status: 'needs_attention' } });
  assert.equal((await api.connect(ground, ctx)).block.phase, 'review');
  replies.push(live());
  assert.equal((await api.place(review, ctx)).block.block_id, 2);
  assert.equal(calls.at(-1).body.refresh, true);
  history.splice(1);
  emit('session_tree');
  replies.push({ ok: true, page: { name: 'P1' }, parts: [] });
  assert.deepEqual((await api.place(status, ctx)).block.remaining, ['U1', 'C1']);
});

test('a lost placement response is reconciled against the bound page before retry', async t => {
  const { api, ctx, replies, calls } = fixture(t);
  await api.place(previewInput, ctx);
  replies.push({ ok: false, error: 'timeout' });
  assert.equal((await api.place(place, ctx)).ok, false);
  const parts = [{ designator: 'C1', lcsc: 'C123' }];
  replies.push({ ok: true, page: { name: 'P2' }, parts });
  assert.equal((await api.place(place, ctx)).ok, false);
  replies.push({ ok: true, page: { name: 'P1' }, parts });
  const restored = await api.place(place, ctx);
  assert.equal(restored.restored, true);
  assert.deepEqual(restored.block.remaining, ['U1']);
  assert.equal(calls.at(-1).url, '/api/eda/inspect/schematic');
  await api.place(place, ctx);
  assert.deepEqual(calls.at(-1).body.components.map(c => c.ref), ['U1']);
});

test('no queue on existing canvas, incomplete blocks, duplicate refs or unrelated pages', async t => {
  const nets = [{ name: 'GND', pins: ['U1.1', 'C1.2'] }];
  assert.equal(blocks.schedule({ ...preview, canvas_occupancy: {} }, blueprint.components, nets), undefined);
  assert.equal(blocks.schedule(preview, [...blueprint.components, { ref: 'R5' }], nets), undefined);
  assert.equal(blocks.schedule(preview, [...blueprint.components, { ref: 'r1' }], nets), undefined);
  const { api, ctx } = fixture(t);
  await api.place(previewInput, ctx);
  const p2Status = await api.place(status, { ...ctx, page: 'P2' });
  assert.equal(p2Status.ok, true);
  assert.equal(p2Status.has_plan, false);
  assert.equal(p2Status.block.phase, 'none');
  assert.equal((await api.place(previewInput, ctx)).ok, false);
});

test('same-page concurrent writes cannot duplicate a batch', async t => {
  const { api, ctx, calls, replies } = fixture(t);
  await api.place(previewInput, ctx);
  let finish;
  replies.push(new Promise(resolve => { finish = resolve; }));
  const flight = api.place(place, ctx);
  assert.equal((await api.place(place, ctx)).ok, false);
  assert.equal(calls.length, 2);
  finish({ ok: true, placed: [{ ref: 'U1' }, { ref: 'C1' }] });
  assert.equal((await flight).block.phase, 'connect');
});

test('reasoning clock disarms on tool start or manual cancellation, only fires in an active block', async t => {
  const { api, ctx, emit } = fixture(t, '15');
  const controller = new AbortController();
  let aborts = 0;
  const delta = () => emit('message_update', { assistantMessageEvent: { type: 'thinking_delta' } }, {
    signal: controller.signal, ui: { notify() {} }, isIdle: () => false, abort: () => aborts++,
  });
  const tick = () => new Promise(resolve => setTimeout(resolve, 35));
  delta(); await tick();
  await api.place(previewInput, ctx);
  delta(); emit('tool_execution_start'); await tick();
  assert.equal(aborts, 0);
  delta(); await tick();
  assert.equal(aborts, 1);
  delta(); controller.abort(); await tick();
  assert.equal(aborts, 1);
});

test('MiniMax script effort reaches the payload, strips legacy betas, clamps DeepSeek-Flash and ignores unrelated providers', () => {
  const p = {
    max_tokens: 262144,
    thinking: { type: 'enabled', budget_tokens: 2048 },
    output_config: { format: 'x' },
    betas: ['interleaved-thinking-2025-05-14'],
  };
  for (const id of ['MiniMax-M4', 'MiniMax-M3.1-Flash', 'DeepSeek-Flash']) {
    const model = { id, provider: 'minimax-cn-coding-plan', api: 'anthropic-messages' };
    const out = scriptPayload(p, model, 'low', true);
    assert.deepEqual(out.output_config, { format: 'x', effort: 'low' });
    assert.deepEqual(out.thinking, { type: 'adaptive' });
    assert.equal(out.betas, undefined);
    assert.equal(out.max_tokens, 16384);
    assert.equal(scriptPayload({ ...p, max_tokens: 3000 }, model, 'medium', true).max_tokens, 3000);
    assert.equal(scriptPayload(p, model, 'low', false).max_tokens, 262144);
    assert.equal(scriptPayload(p, model, 'off', true), undefined);
    assert.equal(scriptPayload(p, { ...model, provider: 'other' }, 'low', true), undefined);
  }
  const dsModel = { id: 'DeepSeek-Flash', provider: 'minimax-cn-coding-plan', api: 'anthropic-messages' };
  assert.equal(scriptPayload(p, dsModel, 'medium', true).output_config.effort, 'high');
  assert.equal(scriptPayload(p, dsModel, 'xhigh', true).output_config.effort, 'max');
  const keptBeta = scriptPayload({ ...p, betas: ['interleaved-thinking-2025-05-14', 'other-beta'] }, dsModel, 'low', true);
  assert.deepEqual(keptBeta.betas, ['other-beta']);
});

test('lockedInput preserves library_uuid/sub_part and schedule keeps power rails as flags even if ports declared dir: out', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'script-blocks-power-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const dir = join(cwd, '.eda-agent', 'modules', 'T2');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'circuit.yaml'), JSON.stringify({
    task_id: 'T2',
    components: [
      { ref: 'U1', lcsc: 'C1', library_uuid: 'lib-1', sub_part: 'U1A' },
      { ref: 'C1', lcsc: 'C2' },
    ],
    ports: [{ name: 'VDD_3V3', dir: 'out' }],
    nets: { VDD_3V3: ['U1.1', 'C1.1'], GND: ['U1.2', 'C1.2'] },
  }));
  const locked = blocks.lockedInput(cwd, 'T2');
  assert.equal(locked.components[0].library_uuid, 'lib-1');
  assert.equal(locked.components[0].sub_part, 'U1A');
  const q = blocks.schedule({
    ok: true, preview_only: true,
    draft_plan: {
      micro_blocks: [{ logical_block_id: 1, refs: ['U1', 'C1'] }],
      wiring_guide: { power_flags: [{ net: 'VDD_3V3' }, { net: 'GND' }] },
    },
  }, locked.components, locked.draft_nets, [], locked);
  assert.deepEqual(q.plan.batches[0].work.map(w => [w.name, w.kind]), [['VDD_3V3', 'flags'], ['GND', 'flags']]);
});

const second = { ...place, block_id: 2 };
const review1 = { block_action: 'reviewed', block_id: 1 };
const review2 = { ...review1, block_id: 2 };
const tail = { flags: [{ net: 'VSYS', pins: ['R1.1'] }], ports: [{ net: 'SENSE', pin: 'R1.2' }] };
const writeOK = { ok: true, created: { wires: 7, flags: 3 }, draft_judge: { status: 'clean', readability_index: 99 } };

async function start(t) {
  const f = fixture(t);
  await f.api.place(previewInput, f.ctx);
  await f.api.place(place, f.ctx);
  return f;
}

test('clean creation receipt cannot advance on shorts, wrong page, PCB fallback or missing evidence', async t => {
  const { api, ctx, calls, replies } = await start(t);
  const short = live(['U1','C1']);
  short.components[0].pins[1].net = 'GND'; // deferred VSYS already shorted
  replies.push(writeOK, short);
  const r = await api.connect(ground, ctx);
  assert.equal(r.block.phase, 'review');
  assert.match(r.block.electrical_issues.join(' '), /短接.*GND.*VSYS/);
  assert.equal(calls.at(-1).body.physical_page, 'uuid');
  assert.equal(calls.at(-1).body.refresh, true);
  assert.equal((await api.place(second, ctx)).ok, false);
  for (const wrong of [
    { ...live(), netlist_source: 'pcb' },
    { ...live(), physical: undefined },
    { ...live(), physical: { ...live().physical, uuid: 'other' } },
    { ...live(), components: [] }, { ok: false, error: 'timeout' },
    { ...live(), components: [...live().components, live().components[0]] },
  ]) {
    replies.push(wrong);
    const blocked = await api.place(review1, ctx);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.block.block_id, 1);
  }
  assert.equal((await api.place(review1, ctx)).block.block_id, 2);
});

test('same name on two disconnected islands, NC, and damage to an earlier block all fail recheck', async t => {
  const { api, ctx, calls, replies } = await start(t);
  await api.connect(ground, ctx);
  await api.place(second, ctx);
  const split = live();
  split.physical.groups['C1.3'] = 9;
  replies.push(writeOK, split);
  const failed = await api.connect(tail, ctx);
  assert.equal(failed.block.phase, 'review');
  assert.match(failed.block.electrical_issues.join(' '), /MID 物理断路.*C1.3/);
  assert.deepEqual(calls.at(-1).body.designators, ['U1','C1','R1']);
  const wrong = live();
  wrong.components[0].pins[0].net = '(NC)';
  replies.push(wrong);
  assert.match((await api.place(review2, ctx)).block.electrical_issues.join(' '), /GND.*U1.1/);
  assert.ok(await api.beforeSubmit(ctx));
  assert.equal((await api.place(review2, ctx)).block.phase, 'verify');
  replies.push(split);
  assert.equal((await api.beforeSubmit(ctx)).block.phase, 'review');
  assert.equal((await api.place(review2, ctx)).block.phase, 'verify');
  assert.equal(await api.beforeSubmit(ctx), undefined);
  const edit = await api.mutate('/api/eda/sch/edit', { action: 'delete' }, 5000, ctx);
  assert.equal(edit.block.phase, 'review');
  assert.deepEqual(edit.block.remaining, []);
  assert.ok(api.incomplete());
  assert.equal((await api.place(review2, ctx)).block.phase, 'verify');
  assert.equal(calls.filter(c => c.url.endsWith('/place') && !c.body.preview_only).length, 2);
});

test('edits and restored checkpoints cannot bypass a broken earlier block or trigger duplicate placement', async t => {
  const { api, ctx, calls, replies, emit } = await start(t);
  await api.connect(ground, ctx);
  await api.mutate('/api/eda/sch/edit', { action: 'modify' }, 5000, ctx);
  assert.equal((await api.place(second, ctx)).ok, false);
  assert.equal((await api.place(review2, ctx)).block.phase, 'place');
  emit('session_start');
  const broken = live(['U1','C1']);
  broken.components[1].pins[1].net = '(NC)';
  replies.push({ ok: true, page: { name: 'P1', uuid: 'uuid' }, parts: [{ designator: 'U1' }, { designator: 'C1' }] }, broken);
  const restored = await api.place(status, ctx);
  assert.equal(restored.block.phase, 'review');
  assert.equal((await api.place(second, ctx)).ok, false);
  assert.equal((await api.connect({ wires: [{ from: 'U1.1', to: 'C1.1' }] }, ctx)).ok, false);
  assert.equal((await api.connect({ no_connect: ['C1.2'] }, ctx)).ok, false);
  assert.equal((await api.place(review2, ctx)).block.phase, 'place');
  assert.deepEqual((await api.place(second, ctx)).block.remaining, []);
  assert.equal(calls.filter(c => c.url.endsWith('/place') && !c.body.preview_only).length, 2);
});

test('a same-logical-block split with only deferred wires still needs a live parts check before advancing', () => {
  const bigParts = [
    ...Array.from({ length: 14 }, (_, i) => ({ ref: `C${i + 1}`, lcsc: 'C123' })),
    { ref: 'R1', lcsc: 'C123' },
  ];
  const noWork = blocks.schedule({
    ok: true, preview_only: true, page: 'P1',
    draft_plan: {
      micro_blocks: [
        { logical_block_id: 1, refs: Array.from({ length: 14 }, (_, i) => `C${i + 1}`) },
        { logical_block_id: 1, refs: ['R1'] },
      ],
    },
  }, bigParts, [{ name: 'LOCAL_BUS', pins: ['C1.1', 'R1.1'] }]);
  assert.deepEqual(blocks.describe(noWork).deferred_nets, ['LOCAL_BUS']);
  blocks.recordPlace(noWork, {
    ok: true,
    placed: Array.from({ length: 14 }, (_, i) => ({ ref: `C${i + 1}` })),
  });
  assert.equal(blocks.describe(noWork).block_id, 1);
  assert.equal(blocks.readyForCheck(noWork), true);
  const refs1 = Array.from({ length: 14 }, (_, i) => `C${i + 1}`);
  const live1 = {
    ok: true, netlist_source: 'schematic',
    physical: { uuid: 'uuid', name: 'P1', refs: refs1, groups: { 'C1.1': 0 } },
    components: refs1.map(designator => ({ designator, page: 'P1', pins: [{ pin: '1', net: '$1N1' }] })),
  };
  assert.equal(blocks.reviewed(noWork, live1, 'P1', 'uuid'), true);
  assert.equal(blocks.describe(noWork).block_id, 2);
});

test('multi-subpart ICs reconcile cleanly with distinct sub_parts and verify U8.1:4 pin syntax while blocking duplicates', () => {
  const dualParts = [{ ref: 'U8', lcsc: 'C7972' }, { ref: 'R1', lcsc: 'C123' }];
  const dualNets = [
    { name: 'GND', pins: ['U8.1:4', 'U8.2:4'] },
    { name: 'OUT_A', pins: ['U8.1:1', 'R1.1'] },
  ];
  const q = blocks.schedule({
    ok: true, preview_only: true,
    draft_plan: {
      micro_blocks: [{ logical_block_id: 1, refs: ['U8', 'R1'] }],
      wiring_guide: { power_flags: [{ net: 'GND' }] },
    },
  }, dualParts, dualNets);
  assert.ok(q);
  // Distinct sub_parts reconcile without false duplicate conflict
  const okReconcile = blocks.reconcilePlacement(q, {
    ok: true, page: { name: 'P1', uuid: 'uuid' }, counts: { parts_total: 3 },
    parts: [
      { designator: 'U8', lcsc: 'C7972', sub_part: 'LM358.1' },
      { designator: 'U8', lcsc: 'C7972', sub_part: 'LM358.2' },
      { designator: 'R1', lcsc: 'C123' },
    ],
  }, 'P1', 'uuid');
  assert.equal(okReconcile, undefined);
  assert.deepEqual(q.progress.placed, ['U8', 'R1']);
  // Real duplicate without distinct sub_parts is still rejected
  const dupErr = blocks.reconcilePlacement(q, {
    ok: true, page: { name: 'P1', uuid: 'uuid' }, counts: { parts_total: 4 },
    parts: [
      { designator: 'U8', lcsc: 'C7972', sub_part: 'LM358.1' },
      { designator: 'U8', lcsc: 'C7972', sub_part: 'LM358.2' },
      { designator: 'R1', lcsc: 'C123' },
      { designator: 'R1', lcsc: 'C123' },
    ],
  }, 'P1', 'uuid');
  assert.match(dupErr ?? '', /冲突/);
  // guardConnect and reviewed accept U8.1:4 / U8.2:4 sub-part pin notation
  assert.equal(blocks.guardConnect(q, { flags: [{ net: 'GND', pins: ['U8.4'] }] }), undefined);
  const verified = blocks.reviewed(q, {
    ok: true, netlist_source: 'schematic',
    physical: {
      uuid: 'uuid', name: 'P1', refs: ['U8', 'R1'],
      groups: { 'U8.4': -1, 'U8.1:4': 1, 'U8.2:4': 2, 'U8.1': 3, 'U8.1:1': 3, 'R1.1': 3 },
    },
    components: [
      { designator: 'U8', page: 'P1', pins: [{ pin: '4', net: 'GND' }, { pin: '1', net: 'OUT_A' }] },
      { designator: 'R1', page: 'P1', pins: [{ pin: '1', net: 'OUT_A' }] },
    ],
  }, 'P1', 'uuid');
  assert.equal(verified, true);
  assert.equal(blocks.describe(q).phase, 'verify');
});
