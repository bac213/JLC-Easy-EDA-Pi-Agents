import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { register } from 'tsx/esm/api';
import {
  PcbBriefSchema,
  PcbConstraintsSchema,
  PcbFloorplanSchema,
  PcbModuleDigestSchema,
  parsePcbBriefYaml,
  renderPcbBriefMarkdown,
  stringifyPcbBriefYaml,
} from '@eda-pi/protocol';
import { sample } from '../scripts/pcb-cases-v1.mjs';

const loader = register({ namespace: 'pcb-handoff' });
test.after(() => loader.unregister());
const use = (n) => loader.import('../src/pcb/' + n + '.ts', import.meta.url);

const {
  classifyNetHeuristic,
  projectBriefForAnchor,
  readPcbBrief,
  readPcbConstraints,
  resolveVerifiedDecouplingForScene,
  savePcbBrief,
  savePcbConstraints,
  scanProjectForPcbHandoff,
} = await use('briefStore');
const { createPcbLayout } = await use('layoutService');
const { placementPolicy } = await use('peripheralPolicy');

function tempWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'eda-pcb-handoff-'));
}

test('protocol PCB schemas validate brief, floorplan, module digest, constraints and markdown rendering', () => {
  const brief = PcbBriefSchema.parse({
    source: 'human_schematic',
    project_name: 'CODER_Audio_Board',
    pcb_id: '4a8c91e2',
    modules: [
      {
        id: 'audio_codec',
        name: '音频编解码器',
        role: 'CODEC',
        anchor_refs: ['U1'],
        power_domains: ['A3V3', 'AGND'],
      },
    ],
    nets: [
      { name: 'MCLK', signal_class: 'clock', priority: 'critical', source_pin: 'U2.PA8', sink_pins: ['U1.16'] },
      { name: 'VREF', signal_class: 'analog_sensitive', priority: 'high', sink_pins: ['U1.19', 'C94.1'] },
    ],
    decoupling_and_peripherals: [
      {
        ref: 'C94',
        value: '100nF',
        role: 'decoupling',
        target_ic: 'U1',
        target_pin: '19',
        target_pin_name: 'VREF',
        net: 'VREF',
        return_net: 'AGND',
        priority_near: true,
        verified: true,
      },
    ],
    pin_functions: [{ ref: 'U1', pin: '16', name: 'MCLK_IN', net: 'MCLK' }],
    uncertain_items: [{ id: 'u1', target: 'C88', question: '确认 C88 归属 U1 还是 U2', candidates: ['U1.17', 'U2.5'] }],
  });

  const yaml = stringifyPcbBriefYaml(brief);
  const parsed = parsePcbBriefYaml(yaml);
  assert.equal(parsed.project_name, 'CODER_Audio_Board');
  assert.equal(parsed.decoupling_and_peripherals[0].target_pin_name, 'VREF');

  const md = renderPcbBriefMarkdown(parsed);
  assert.match(md, /CODER_Audio_Board/);
  assert.match(md, /MCLK/);
  assert.match(md, /C94/);
  assert.match(md, /C88/);

  const fp = PcbFloorplanSchema.parse({
    power_tree: [{ rail: 'A3V3', from_ref: 'U4', to_refs: ['U1'] }],
    zones: [{ module_id: 'audio_codec', label: 'Audio', x_mm: 0, y_mm: 0, width_mm: 20, height_mm: 15 }],
    anchors: [{ ref: 'U1', module_id: 'audio_codec', x_mm: 10, y_mm: 7.5, rotation_deg: 0 }],
  });
  assert.equal(fp.schema_version, 'pcb-floorplan/v1');

  const digest = PcbModuleDigestSchema.parse({
    module_id: 'audio_codec',
    anchor_ref: 'U1',
    occupied_bbox_mm: { min_x: -4, min_y: -6, max_x: 8, max_y: 4 },
    exit_ports: [
      {
        net: 'MCLK',
        signal_class: 'clock',
        ref: 'R29',
        pin: '2',
        x_mm: 5.0,
        y_mm: 1.3,
        exit_dir: 'right',
        priority: 'critical',
      },
    ],
    local_copper_status: { placed_count: 7, connected_local_nets: ['MCLK', 'VREF'], unresolved_nets: [] },
  });
  assert.equal(digest.exit_ports[0].exit_dir, 'right');

  const constraints = PcbConstraintsSchema.parse({
    locked_refs: [{ ref: 'U1', source: 'human', reason: '主件已定位' }],
    assembly_clearances: [{ ref: 'U1', edges_mm: [1, 1, 1, 1], source: 'human' }],
  });
  assert.equal(constraints.assembly_clearances[0].edges_mm[0], 1);
});

test('scanProjectForPcbHandoff distinguishes Path A (agent contract) vs Path B (human schematic) and flags shared-rail decoupling ambiguity', () => {
  const dirA = tempWorkspace();
  const dirB = tempWorkspace();
  try {
    // Path A: agent-drawn schematic with plan.yaml + circuit.yaml
    fs.mkdirSync(path.join(dirA, '.eda-agent', 'modules', 'power'), { recursive: true });
    fs.writeFileSync(
      path.join(dirA, '.eda-agent', 'plan.yaml'),
      'project: AudioKit\nversion: 1\ntasks:\n  - id: T1\n    name: Power\n    status: completed\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(dirA, '.eda-agent', 'modules', 'power', 'circuit.yaml'),
      'module: power\ncomponents:\n  - ref: U1\n    value: ES8388\n  - ref: R1\n    value: 33R\n  - ref: C99\n    value: 100nF\nnets:\n  - name: MCLK\n    pins: [U1.1, R1.1]\n',
      'utf8',
    );

    const scene = sample([
      [3.7, 1.7, 2, 1, -1],
      [3.7, -1.7, 2, 1, -1],
    ]);
    // Add a second IC sharing A3V3 and a shared decoupling cap C50
    const u2 = structuredClone(scene.parts[0]);
    u2.id = 'u2-id';
    u2.ref = 'U2';
    u2.pins = u2.pins.map((p, idx) => ({
      ...p,
      id: `u2-p${idx}`,
      net: idx === 0 ? 'A3V3' : idx === 1 ? 'GND' : '',
    }));
    scene.parts[0].pins[0].net = 'A3V3';
    const c50 = structuredClone(scene.parts.at(-1));
    c50.id = 'c50-id';
    c50.ref = 'C50';
    c50.name = '100nF';
    c50.pins = [
      { ...c50.pins[0], id: 'c50-1', net: 'A3V3' },
      { ...c50.pins[1], id: 'c50-2', net: 'GND' },
    ];
    scene.parts.push(u2, c50);

    const scanA = scanProjectForPcbHandoff(dirA, scene);
    assert.equal(scanA.contracts.has_plan_yaml, true);
    assert.equal(scanA.contracts.modules.length, 1);
    assert.ok(scanA.pcb.diff_vs_contract.only_in_circuit_yaml.includes('C99'));
    assert.ok(scanA.pcb.diff_vs_contract.only_in_pcb.includes('C50'));

    const c50Cand = scanA.pcb.decoupling_candidates.find((c) => c.ref === 'C50');
    assert.ok(c50Cand);
    assert.equal(c50Cand.needs_ownership_confirm, true);
    assert.deepEqual(c50Cand.shared_ics_on_rail.sort(), ['U1', 'U2']);

    // Path B: hand-drawn schematic (no .eda-agent contracts)
    const scanB = scanProjectForPcbHandoff(dirB, scene);
    assert.equal(scanB.detected_source, 'human_schematic');
    assert.equal(scanB.contracts.has_plan_yaml, false);
    assert.equal(scanB.pcb.decoupling_candidates.length, 1);

    assert.equal(classifyNetHeuristic('MCLK').signal_class, 'clock');
    assert.equal(classifyNetHeuristic('USB_DP').signal_class, 'diff_pair');
    assert.equal(classifyNetHeuristic('A3V3').signal_class, 'power_rail');
    assert.equal(classifyNetHeuristic('AGND').signal_class, 'power_gnd');
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('savePcbBrief persists yaml/md and feeds verified pin names + evidence into layoutService & localEvidence without leaking private ids', async () => {
  const dir = tempWorkspace();
  try {
    const saved = savePcbBrief(dir, {
      source: 'agent_contract',
      project_name: 'PRIVATE_PROJ_NAME',
      modules: [{ id: 'm1', name: 'Codec', anchor_refs: ['U1'] }],
      nets: [{ name: 'S1', signal_class: 'clock', priority: 'critical', route_note: '优先直出' }],
      decoupling_and_peripherals: [
        {
          ref: 'C2',
          value: '100nF',
          role: 'decoupling',
          target_ic: 'U1',
          target_pin: '2',
          target_pin_name: 'MCLK_PIN',
          net: 'S1',
          verified: true,
        },
      ],
      pin_functions: [{ ref: 'U1', pin: '2', name: 'MCLK_PIN', net: 'S1' }],
    });
    assert.ok(fs.existsSync(saved.yamlPath));
    assert.ok(fs.existsSync(saved.mdPath));

    const loaded = readPcbBrief(dir);
    assert.ok(loaded);

    savePcbConstraints(dir, { locked_refs: [{ ref: 'U1', source: 'human' }] });
    assert.equal(readPcbConstraints(dir)?.locked_refs[0].ref, 'U1');

    const scene = sample([
      [3.7, 1.7, 2, 1, -1],
      [3.7, -1.7, 2, 1, -1],
    ]);
    for (const c of scene.parts) c.addIntoBom ??= true;
    scene.target.project = 'PRIVATE_UUID';

    let seenByAgent;
    const run = createPcbLayout(
      {
        async callCliCommand(cmd, p) {
          if (cmd === 'session.list') return [{ sessionId: 's1', status: 'alive', headless: false }];
          return p.args?.plan ? p.args.plan.moves.length : { scene: structuredClone(scene), stamp: 'b'.repeat(64) };
        },
      },
      (fn) => fn(),
      undefined,
      undefined,
      async (input) => {
        seenByAgent = input;
        return { summary: 'ok', candidates: [] };
      },
      () => loaded,
    );

    const preview = await run({ action: 'preview', session: 's1', compare: true, discover: true });
    assert.ok(Array.isArray(preview.briefEvidence));
    assert.ok(preview.briefEvidence.some((e) => e.ref === 'C2' && e.pinName === 'MCLK_PIN' && e.verified));

    await run({ action: 'agent', ticket: preview.ticket, provider: 'offline', modelId: 'pcb-model' });
    assert.ok(seenByAgent);
    assert.equal(seenByAgent.anchor.pins.find((p) => p.pin === '2')?.name, 'MCLK_PIN');
    assert.equal(seenByAgent.netClasses?.S1?.signal_class, 'clock');
    assert.doesNotMatch(JSON.stringify(seenByAgent), /PRIVATE_/);

    const projected = projectBriefForAnchor(loaded, 'U1', ['C2']);
    assert.equal(projected.pinNames.get('2'), 'MCLK_PIN');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verified pcb-brief decoupling unlocks 仅电源地 caps across shared high-fanout rails without guessing multi-VDD pins', async () => {
  const mm = (n) => Math.round(n * 1e6);
  const box = (x, y, w, h) => ({
    minXNm: mm(x - w / 2),
    minYNm: mm(y - h / 2),
    maxXNm: mm(x + w / 2),
    maxYNm: mm(y + h / 2),
  });
  const pin = (id, n, net, x, y) => ({
    id: `${id}.${n}`,
    number: String(n),
    net,
    layer: 1,
    xNm: mm(x),
    yNm: mm(y),
    bounds: box(x, y, 0.35, 0.35),
  });
  const body = (id, x, y, w, h, pins, fixed = false) => {
    const frame = box(x, y, w, h);
    return {
      id,
      ref: id,
      name: id.startsWith('C') ? '100nF' : 'IC',
      xNm: mm(x),
      yNm: mm(y),
      frame,
      bounds: frame,
      layer: 1,
      rotation: 0,
      fixed,
      addIntoBom: true,
      pins,
    };
  };

  // U1 has TWO 3V3 pins (pin 1, pin 2) and ONE unique A3V3 pin (pin 3).
  // Plus 9 other parts on 3V3 so fanout > 8 (high-fanout shared rail!).
  const u1 = body(
    'U1',
    0,
    0,
    8,
    8,
    [
      pin('U1', 1, '3V3', 3.7, 2.0),
      pin('U1', 2, '3V3', 3.7, -2.0),
      pin('U1', 3, 'A3V3', -3.7, 0),
      pin('U1', 4, 'GND', 0, -3.7),
    ],
    true,
  );
  const c10 = body('C10', 30, 0, 2.0, 1.0, [
    pin('C10', 1, '3V3', 29.5, 0),
    pin('C10', 2, 'GND', 30.5, 0),
  ]);
  const c11 = body('C11', 34, 0, 2.0, 1.0, [
    pin('C11', 1, 'A3V3', 33.5, 0),
    pin('C11', 2, 'AGND', 34.5, 0),
  ]);
  // 8 extra devices sharing 3V3 (so total neighbours on 3V3 = 10 > 8)
  const extraRailParts = Array.from({ length: 8 }, (_, idx) =>
    body(
      `U${idx + 2}`,
      -15 + idx * 3,
      -16,
      1.8,
      1.8,
      [pin(`U${idx + 2}`, 1, '3V3', -15 + idx * 3, -16), pin(`U${idx + 2}`, 2, 'GND', -15 + idx * 3 + 0.5, -16)],
      true,
    ),
  );

  const scene = {
    target: { project: 'proj-decouple', pcb: 'pcb-decouple', tab: 'tab-1' },
    board: box(0, 0, 40, 40),
    outlineId: 'edge',
    parts: [u1, c10, c11, ...extraRailParts],
    selected: ['U1'], // single-anchor discover mode!
    silk: [],
    obstacles: [],
  };

  let currentBrief = null;
  let lastApplyArgs = null;
  const run = createPcbLayout(
    {
      async callCliCommand(cmd, p) {
        if (cmd === 'session.list') return [{ sessionId: 's1', status: 'alive', headless: false }];
        if (p?.args?.plan) {
          lastApplyArgs = p.args;
          // Mirror pcbApply.ts re-check with plan.decoupling bound into placementPolicy
          const verified = placementPolicy(
            { ...structuredClone(scene), ...(p.args.plan.decoupling?.length ? { decoupling: p.args.plan.decoupling } : {}) },
            p.args.toggled,
          ).check(() => p.args.plan.moves);
          assert.equal(JSON.stringify(verified), JSON.stringify(p.args.plan));
          return verified.moves.length;
        }
        return { scene: structuredClone(scene), stamp: 'c'.repeat(64) };
      },
    },
    (fn) => fn(),
    undefined,
    undefined,
    undefined,
    () => currentBrief,
  );

  // 1. Without pcb-brief.yaml -> both C10 and C11 stay skipped with 仅电源地，需确认供电归属
  const noBrief = await run({ action: 'preview', session: 's1', compare: true, discover: true });
  assert.equal(noBrief.review.moves.length, 0);
  assert.match(noBrief.review.skipped.find((s) => s.ref === 'C10')?.reason ?? '', /仅电源地/);
  assert.match(noBrief.review.skipped.find((s) => s.ref === 'C11')?.reason ?? '', /仅电源地/);

  // 2. With unverified brief (verified: false) -> STILL skipped!
  currentBrief = PcbBriefSchema.parse({
    source: 'human_schematic',
    project_name: 'DecoupleTest',
    decoupling_and_peripherals: [
      { ref: 'C10', value: '100nF', role: 'decoupling', target_ic: 'U1', target_pin: '2', net: '3V3', verified: false },
    ],
  });
  const unverified = await run({ action: 'preview', session: 's1', compare: true, discover: true });
  assert.equal(unverified.review.moves.length, 0);
  assert.match(unverified.review.skipped.find((s) => s.ref === 'C10')?.reason ?? '', /仅电源地/);

  // 3. Verified brief WITHOUT target_pin on multi-3V3-pin U1 -> C10 STILL NOT guessed, gapHint shown!
  //    While C11 on unique A3V3 pin (pin 3) resolves automatically even without target_pin!
  currentBrief = PcbBriefSchema.parse({
    source: 'human_schematic',
    project_name: 'DecoupleTest',
    decoupling_and_peripherals: [
      { ref: 'C10', value: '100nF', role: 'decoupling', target_ic: 'U1', net: '3V3', verified: true },
      { ref: 'C11', value: '100nF', role: 'decoupling', target_ic: 'U1', net: 'A3V3', verified: true },
    ],
  });
  const partial = await run({ action: 'preview', session: 's1', compare: true, discover: true });
  assert.deepEqual(partial.review.moves.map((m) => m.ref), ['C11']);
  assert.equal(partial.review.moves[0].target, '3');
  assert.match(partial.review.skipped.find((s) => s.ref === 'C10')?.reason ?? '', /仅电源地/);
  assert.match(partial.briefEvidence.find((e) => e.ref === 'C10')?.gapHint ?? '', /多个电源脚/);

  // 4. Verified brief WITH explicit target_pin: '2' for C10 + unique A3V3 for C11 -> BOTH admitted & confirm passes!
  currentBrief = PcbBriefSchema.parse({
    source: 'agent_contract',
    project_name: 'DecoupleTest',
    decoupling_and_peripherals: [
      { ref: 'C10', value: '100nF', role: 'decoupling', target_ic: 'U1', target_pin: '2', net: '3V3', verified: true },
      { ref: 'C11', value: '100nF', role: 'decoupling', target_ic: 'U1', net: 'A3V3', verified: true },
    ],
  });
  assert.equal(resolveVerifiedDecouplingForScene(scene, currentBrief).length, 2);
  const full = await run({ action: 'preview', session: 's1', compare: true, discover: true });
  assert.deepEqual(full.review.moves.map((m) => m.ref).sort(), ['C10', 'C11']);
  assert.equal(full.review.moves.find((m) => m.ref === 'C10')?.target, '2');
  assert.equal(full.review.moves.find((m) => m.ref === 'C11')?.target, '3');
  assert.ok(full.scope.links.every((l) => l.verifiedBrief === true && l.active === true));

  const confirmed = await run({
    action: 'confirm',
    ticket: full.ticket,
    ...(full.translation ? { choice: 'best' } : {}),
  });
  assert.equal(confirmed.count, 2);
  assert.equal(lastApplyArgs?.plan?.decoupling?.length, 2);
});

test('P0 regression: scanProjectForPcbHandoff flags zero-capacitor ICs via missing_decoupling_ics', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-pcb-zero-cap-'));
  try {
    const bareIcScene = {
      target: { pcb: 'pcb-zero-cap-12345678' },
      board: { minXNm: 0, minYNm: 0, maxXNm: 50_000_000, maxYNm: 40_000_000 },
      parts: [
        {
          id: 'u1',
          ref: 'U1',
          name: 'STM32G431',
          layer: 1,
          xNm: 25_000_000,
          yNm: 20_000_000,
          rotation: 0,
          bounds: { minXNm: 20_000_000, minYNm: 15_000_000, maxXNm: 30_000_000, maxYNm: 25_000_000 },
          pins: [
            { pin: '1', number: '1', net: '3V3', xNm: 20_000_000, yNm: 20_000_000, layer: 1 },
            { pin: '2', number: '2', net: 'GND', xNm: 20_000_000, yNm: 19_000_000, layer: 1 },
            { pin: '3', number: '3', net: 'A3V3', xNm: 20_000_000, yNm: 18_000_000, layer: 1 },
            { pin: '4', number: '4', net: 'PA0', xNm: 30_000_000, yNm: 20_000_000, layer: 1 },
            { pin: '5', number: '5', net: 'PA1', xNm: 30_000_000, yNm: 19_000_000, layer: 1 },
            { pin: '6', number: '6', net: 'PA2', xNm: 30_000_000, yNm: 18_000_000, layer: 1 },
          ],
        },
      ],
    };
    const scan = scanProjectForPcbHandoff(dir, bareIcScene);
    assert.equal(scan.pcb?.decoupling_candidates.length, 0);
    assert.equal(scan.pcb?.missing_decoupling_ics?.length, 1);
    assert.equal(scan.pcb?.missing_decoupling_ics?.[0].ref, 'U1');
    assert.deepEqual(scan.pcb?.missing_decoupling_ics?.[0].power_nets.sort(), ['3V3', 'A3V3']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
