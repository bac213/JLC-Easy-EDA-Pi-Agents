import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { register } from 'tsx/esm/api';

const loader = register({ namespace: 'context-offloading' });
test.after(() => loader.unregister());

const offloadMod = await loader.import('../../agent-assets/extensions/eda-tools/offload.ts', import.meta.url);
const slimMod = await loader.import('../../agent-assets/extensions/eda-tools/interactiveSlim.ts', import.meta.url);
const extMod = await loader.import('../../agent-assets/extensions/eda-tools/index.ts', import.meta.url);
const yamlPkg = await import('../../protocol/node_modules/yaml/dist/index.js').catch(() => null);

const {
  compactJson,
  maybeOffloadToolText,
  pruneHistoricalImagesBatch,
  resetOffloadSequenceForTest,
  serializeYamlWithSections,
  utf8Bytes,
} = offloadMod;

const {
  createInteractiveSlimState,
  slimInspectSelectionResult,
  slimTrialEditResult,
  slimUpdatePlanResult,
  slimVoxelResult,
} = slimMod;

function tempWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'eda-ctx-offload-'));
}

test('serializeYamlWithSections produces valid YAML 1.2 with exact 1-based section line numbers', () => {
  const sample = {
    ok: true,
    schematic: 'Audio_Main',
    bounds_mm: [-3.78, -4.19, 3.78, 3.78],
    ascii_block: '              1    1\n    0123456789012345\n00  ....@@@@....',
    named_nets: [
      { net: '$2N45', pins: ['CODER.3', 'C83.1'], note: 'keep: short # analog' },
      { net: 'A3V3', pins: ['CODER.42', 'C91.1'], note: 'true' },
    ],
  };

  const res = serializeYamlWithSections(sample, {
    toolName: 'eda_netlist_query',
    originalBytes: 12345,
    generatedAt: '2026-12-16T00:00:00.000Z',
  });

  const lines = res.yaml.split('\n');
  for (const sec of res.sections) {
    assert.ok(
      lines[sec.start_line - 1].startsWith(`${sec.key}:`),
      `expected line ${sec.start_line} to start with "${sec.key}:", got: ${lines[sec.start_line - 1]}`,
    );
  }

  // Round-trip verify with yaml parser when available
  if (yamlPkg?.parse) {
    const reparsed = yamlPkg.parse(res.yaml);
    assert.deepEqual(reparsed, sample);
  }
});

test('slimTrialEditResult strips edits history, deduplicates degradations, and shrinks payload >70%', () => {
  const degs = Array.from({ length: 5 }, (_, i) => ({
    code: `deg_${i}`,
    severity: i < 2 ? 'blocker' : 'warn',
    summary: `启发式降质项 #${i}：CODER.${10 + i}(ADC_I${i}) 外引受阻，需要松开周边器件通道`,
  }));
  const raw = {
    ok: true,
    proposal_id: 'prop-9',
    parent_proposal_id: 'prop-8',
    step_count: 9,
    session: 'sess-1',
    ticket: 'tkt-1',
    anchor_ref: 'CODER',
    workbench_url: '/pcb-layout?session=sess-1&proposal=prop-9',
    edit: { kind: 'move', ref: 'C83', rightMm: 0.5, upMm: -0.2 },
    edits: Array.from({ length: 9 }, (_, i) => ({
      kind: 'batch',
      edits: [
        { kind: 'move', ref: `R${10 + i}`, rightMm: -1.2, upMm: 2.3, turn: 90 },
        { kind: 'move', ref: `C${80 + i}`, rightMm: 0.8, upMm: -1.1 },
      ],
    })),
    updated_parts_geometry: [{ ref: 'C83', rotation: 90, mm: 2.4, center_mm: [-1.2, -6.6] }],
    ready_to_adopt: false,
    pending_collisions_count: 1,
    pending_collisions: [{ ref: 'C83', conflicts_with: ['R22'], kind: 'movable_overlap' }],
    summary: '[9 步联动] 微调 C83',
    warning: null,
    metrics_diff: {
      before: { moveCount: 24, maxMm: 7.22, totalMm: 104.46, crossings: 8, blockedRefs: 13 },
      after: { moveCount: 24, maxMm: 6.1, totalMm: 98.2, crossings: 6, blockedRefs: 10 },
      badges: ['交叉 8 → 6', '最大脚距 7.22 → 6.10 mm'],
    },
    step_metrics_diff: {
      before: { moveCount: 24, maxMm: 6.5, totalMm: 100.1, crossings: 6, blockedRefs: 10 },
      after: { moveCount: 24, maxMm: 6.1, totalMm: 98.2, crossings: 6, blockedRefs: 10 },
      badges: ['最大脚距 6.50 → 6.10 mm'],
    },
    degradations_before: degs,
    degradations_after: degs,
    note: '继续挪开冲突邻件',
  };

  const prettyBytes = utf8Bytes(JSON.stringify(raw, null, 2));
  const slimSame = slimTrialEditResult(raw);
  const slimSameBytes = utf8Bytes(compactJson(slimSame));

  assert.equal('edits' in slimSame, false);
  assert.equal('degradations_before' in slimSame, false);
  assert.equal('degradations_after' in slimSame, false);
  assert.equal(slimSame.degradations_unchanged, true);
  assert.deepEqual(slimSame.degradations_count, { blocker: 2, warn: 3 });
  assert.equal('before' in slimSame.metrics_diff, false);
  assert.deepEqual(slimSame.metrics_diff.badges, raw.metrics_diff.badges);
  assert.ok(slimSameBytes < prettyBytes * 0.3, `expected >70% savings, got ${slimSameBytes} vs ${prettyBytes}`);

  // When degradations change, keep degradations_after and compute diff
  const rawChanged = {
    ...raw,
    degradations_after: degs.slice(1),
  };
  const slimChanged = slimTrialEditResult(rawChanged);
  assert.equal(slimChanged.degradations_unchanged, undefined);
  assert.equal(slimChanged.degradations_after.length, 4);
  assert.equal(slimChanged.degradations_diff.resolved.length, 1);
  assert.equal(slimChanged.degradations_diff.added, undefined);
});

test('slimInspectSelectionResult writes full YAML offload and keeps compact inline <5KB', () => {
  const cwd = tempWorkspace();
  resetOffloadSequenceForTest();
  try {
    const raw = {
      ok: true,
      reused_live_ticket: true,
      session: 'sess-1',
      session_title: 'JLCEDA Pro',
      ticket: 'tkt-inspect',
      proposal_id: 'prop-0',
      workbench_url: '/pcb-layout?session=sess-1&proposal=prop-0',
      coord_convention: 'mm relative to anchor CODER center (0,0)',
      gap_mm: 0.3,
      anchor: {
        ref: 'CODER',
        name: 'AK5552VN',
        bounds_mm: [-3.78, -4.19, 3.78, 3.78],
        pins: Array.from({ length: 32 }, (_, i) => ({
          pin: String(i + 1),
          net: i % 2 === 0 ? 'A3V3' : `$2N${i}`,
          xy_mm: [-3.4, -3 + i * 0.2],
        })),
      },
      metrics: { moveCount: 24, maxMm: 7.22, crossings: 8 },
      degradations: [{ code: 'clock_exit_blocked', severity: 'blocker', summary: 'MCLK 出口受阻' }],
      moves: Array.from({ length: 24 }, (_, i) => ({
        ref: `C${80 + i}`,
        name: '100nF',
        net: `$2N${40 + i}`,
        target_pin: String((i % 12) + 1),
        mm: 4.5 + i * 0.1,
        rotation: 90,
        rotatable: true,
        center_mm: [-8.4 + i * 0.3, -4.3],
        size_mm: [1.6, 0.8],
        bounds_mm: [-9.2, -4.7, -7.6, -3.9],
        pads: [
          { pin: '1', net: `$2N${40 + i}`, bounds_mm: [-9.1, -4.6, -8.5, -4.0] },
          { pin: '2', net: 'AGND', bounds_mm: [-8.1, -4.6, -7.6, -4.0] },
        ],
      })),
      skipped: [{ ref: 'C91', reason: 'A3V3 / AGND · 仅电源地' }],
      routes_summary: {
        local_total: 24,
        local_blocked: 10,
        exit_total: 22,
        exit_blocked: 6,
        blocked_items: Array.from({ length: 16 }, (_, i) => ({
          kind: 'exit',
          ref: 'CODER',
          pin: String(i + 1),
          net: `NET_${i}`,
          reason: '未找到避障路径',
        })),
      },
      persisted_constraints: { lockedRefs: [], protectedExits: [{ ref: 'CODER', pin: '47', net: 'ADC_I+' }] },
    };

    const prettyBytes = utf8Bytes(JSON.stringify(raw, null, 2));
    const slim = slimInspectSelectionResult(raw, { cwd, sessionId: 'sess-abc123' });
    const slimBytes = utf8Bytes(compactJson(slim));

    assert.ok(slim._offloaded?.path?.endsWith('.yaml'));
    assert.ok(slimBytes < 5000, `expected slim inspect < 5000B, got ${slimBytes}`);
    assert.ok(slimBytes < prettyBytes * 0.3, `expected >70% savings, got ${slimBytes} vs ${prettyBytes}`);
    assert.equal(slim.moves_compact.length, 24);
    assert.equal(slim.anchor.pin_count, 32);
    assert.equal(slim.anchor.pins_omitted, 8);
    assert.equal(slim.routes_summary.blocked_sample.length, 12);
    assert.equal(slim.routes_summary.blocked_omitted, 4);

    // Offloaded YAML exists on disk and preserves full moves + pads
    const absPath = path.join(cwd, slim._offloaded.path);
    assert.ok(fs.existsSync(absPath));
    const yamlText = fs.readFileSync(absPath, 'utf8');
    if (yamlPkg?.parse) {
      const parsed = yamlPkg.parse(yamlText);
      assert.equal(parsed.moves.length, 24);
      assert.equal(parsed.anchor.pins.length, 32);
    }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('slimVoxelResult emits full compact baseline on map and minimal delta on subsequent plan calls', () => {
  const state = createInteractiveSlimState();
  const makeVoxel = (movedRef, movedCol) => ({
    ok: true,
    ticket: 'tkt-vox',
    proposal_id: movedRef ? 'prop-2' : null,
    ready_to_adopt: false,
    grid_meta: {
      cell_mm: 0.5,
      cols: 44,
      rows: 41,
      origin_mm: [150, -100],
      top_y_mm: -60,
      coord_convention: 'col 0=左(-X), row 0=画布最上方(+Y)...',
    },
    symbol_guide: '@=主IC, A..Z=外围器件, 1..9=自动网, o=过孔, v=空位',
    legend: Array.from({ length: 25 }, (_, i) => {
      const ref = i === 0 ? 'CODER' : `C${80 + i}`;
      const col = ref === movedRef ? movedCol : 10 + i;
      return {
        symbol: i === 0 ? '@' : String.fromCharCode(64 + i),
        ref,
        layer: 1,
        col_range: [col, col + 2],
        row_range: [12, 14],
        center_cell: [col + 1, 13],
      };
    }),
    trace_legend: [
      { symbol: '-', net: 'ADC_I-', display_label: 'ADC_I-', source: 'proposed', layers: [1] },
      { symbol: '+', net: 'ADC_I+', display_label: 'ADC_I+', source: 'proposed', layers: [1] },
    ],
    via_pockets: Array.from({ length: 12 }, (_, i) => ({ col: 10 + i, row: 18 })),
    layers: [{ layer_id: 1, label: 'L1(Top)', ascii: '    012345\n00  ..@@..\n01  ..@@..' }],
    routing_summary: {
      proposed_tracks: 12,
      proposed_vias: 0,
      unresolved_count: 2,
      proposed_nets: ['ADC_I-', 'ADC_I+'],
      unresolved_items: [
        { conn: 'CODER.47->R13.2', net: 'ADC_I+', reason: '路径被阻挡' },
      ],
      tracks: Array.from({ length: 12 }, (_, i) => ({
        symbol: '-',
        net: `NET_${i}`,
        display_label: `NET_${i}`,
        status: 'proposed',
        layer: 1,
        from: `CODER.${i}`,
        to: `R${i}.1`,
        path_cells: Array.from({ length: 14 }, (_, j) => [10 + j, 20]),
      })),
      active_hints_count: 0,
    },
    note: '完成 3D 网格更新',
  });

  // 1. First voxel_map call -> full compact baseline
  const raw1 = makeVoxel(null, 0);
  const pretty1 = utf8Bytes(JSON.stringify(raw1, null, 2));
  const slim1 = slimVoxelResult(raw1, state, 'eda_pcb_voxel_map');
  assert.equal(slim1.legend_delta, undefined);
  assert.equal(slim1.legend.length, 25);
  assert.ok(slim1.symbol_guide);
  assert.ok(Array.isArray(slim1.routing_summary.tracks_compact));
  assert.equal('tracks' in slim1.routing_summary, false);
  assert.deepEqual(slim1.layers, raw1.layers); // ASCII untouched

  // 2. Subsequent voxel_plan call moving only 1 cap -> delta!
  const raw2 = makeVoxel('C82', 30);
  const slim2 = slimVoxelResult(raw2, state, 'eda_pcb_voxel_plan');
  const slim2Bytes = utf8Bytes(compactJson(slim2));
  assert.equal(slim2.legend_delta, true);
  assert.equal(slim2.legend_changed.length, 1);
  assert.ok(slim2.legend_changed[0].includes('C82'));
  assert.equal(slim2.legend_unchanged_count, 24);
  assert.equal(slim2.symbol_guide, undefined);
  assert.equal(slim2.grid_meta.unchanged, true);
  assert.equal(slim2.trace_legend_unchanged, true);
  assert.equal(slim2.via_pockets_unchanged, true);
  assert.ok(slim2Bytes < pretty1 * 0.25, `expected delta voxel_plan <25% of pretty, got ${slim2Bytes} vs ${pretty1}`);

  // 3. Explicit voxel_map refresh always returns full baseline again
  const slim3 = slimVoxelResult(raw2, state, 'eda_pcb_voxel_map');
  assert.equal(slim3.legend_delta, undefined);
  assert.equal(slim3.legend.length, 25);
});

test('slimUpdatePlanResult omits full plan echo while keeping paths and task summary', () => {
  const raw = {
    ok: true,
    plan_yaml_path: '.eda-agent/plan.yaml',
    plan_md_path: '.eda-agent/plan.md',
    plan: {
      project: 'Demo',
      version: '1.0',
      tasks: [
        { id: 'T1-power', title: '电源模块', status: 'selection_locked', target_page: 'P1_Power', huge_blob: 'x'.repeat(4000) },
      ],
    },
  };
  const slim = slimUpdatePlanResult(raw);
  assert.equal('plan' in slim, false);
  assert.equal(slim.plan_yaml_path, '.eda-agent/plan.yaml');
  assert.equal(slim.task_count, 1);
  assert.equal(slim.tasks_summary[0].id, 'T1-power');
});

test('Track B maybeOffloadToolText offloads >8KB static JSON & MCP text to YAML, skips Track A & read', () => {
  const cwd = tempWorkspace();
  resetOffloadSequenceForTest();
  try {
    // 1. Oversized eda_netlist_query (>8KB compact) -> offloaded to .yaml
    const bigNetlist = {
      ok: true,
      schematic: 'Main',
      schematic_pages: ['P1', 'P2'],
      total_components: 140,
      dnp_components: 4,
      total_nets: 180,
      named_nets_shown: 140,
      named_nets: Array.from({ length: 140 }, (_, i) => ({
        net: `SIG_BUS_NET_${i}`,
        pins: Array.from({ length: 8 }, (_, j) => `U${j + 1}.PIN_${i + 1}`),
      })),
    };
    const off1 = maybeOffloadToolText({
      cwd,
      sessionId: 'sess-trackb',
      toolName: 'eda_netlist_query',
      text: compactJson(bigNetlist),
    });
    assert.ok(off1, 'expected oversized eda_netlist_query to be offloaded');
    const stub1 = JSON.parse(off1.replacementText);
    assert.equal(stub1.total_components, 140);
    assert.equal(stub1.named_nets_preview.length, 18);
    assert.ok(fs.existsSync(path.join(cwd, stub1._offloaded.path)));

    // 2. Oversized eda_pcb_handoff_scan preserves PcbChatToolCard uncertain caps count
    const bigHandoff = {
      ok: true,
      detected_source: 'human_schematic',
      pcb: {
        total_parts: 150,
        total_nets: 90,
        decoupling_candidates: Array.from({ length: 90 }, (_, i) => ({
          ref: `C${i + 1}`,
          net: 'A3V3',
          value: '100nF',
          needs_ownership_confirm: i < 3,
          extra_details: 'detail_padding_'.repeat(8),
        })),
      },
    };
    const off2 = maybeOffloadToolText({
      cwd,
      sessionId: 'sess-trackb',
      toolName: 'eda_pcb_handoff_scan',
      text: compactJson(bigHandoff),
    });
    assert.ok(off2, 'expected oversized eda_pcb_handoff_scan to be offloaded');
    const stub2 = JSON.parse(off2.replacementText);
    assert.equal(stub2.detected_source, 'human_schematic');
    assert.equal(stub2.pcb.total_parts, 150);
    assert.equal(stub2.pcb.decoupling_candidates.filter((c) => c.needs_ownership_confirm).length, 3);

    // 3. Oversized plain-text MCP PDF read -> offloaded to .yaml
    const bigPdfText = Array.from({ length: 160 }, (_, i) => `Page 12 Line ${i + 1}: Absolute Maximum Ratings VDD = 3.6V, Imax = 500mA`).join('\n');
    const off3 = maybeOffloadToolText({
      cwd,
      sessionId: 'sess-trackb',
      toolName: 'mcp__pdf_reader__read',
      text: bigPdfText,
    });
    assert.ok(off3, 'expected oversized mcp__pdf_reader__read to be offloaded');
    const stub3 = JSON.parse(off3.replacementText);
    assert.equal(stub3.total_lines, 160);
    assert.ok(stub3.head_preview.includes('Page 12 Line 1'));
    assert.ok(fs.existsSync(path.join(cwd, stub3._offloaded.path)));

    // 4. Track A tools and built-in read are never generically offloaded
    assert.equal(
      maybeOffloadToolText({ cwd, toolName: 'read', text: 'x'.repeat(20000) }),
      null,
    );
    assert.equal(
      maybeOffloadToolText({ cwd, toolName: 'eda_pcb_voxel_plan', text: JSON.stringify({ big: 'x'.repeat(20000) }) }),
      null,
    );

    // 5. Small payload <= 8KB is untouched
    assert.equal(
      maybeOffloadToolText({ cwd, toolName: 'eda_netlist_query', text: JSON.stringify({ ok: true, total_nets: 5 }) }),
      null,
    );
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('pruneHistoricalImagesBatch preserves KV prompt cache prefix stability across image batches', () => {
  const makeMsg = (idx) => ({
    role: 'toolResult',
    toolName: 'eda_pcb_trial_edit',
    content: [
      { type: 'text', text: `{"step":${idx}}` },
      { type: 'image', data: `img-b64-${idx}`, mimeType: 'image/png' },
    ],
  });

  // 1..5 images -> no pruning at all (keepRecent=2, batchSize=4 => trigger at 6)
  for (let n = 1; n <= 5; n++) {
    const msgs = Array.from({ length: n }, (_, i) => makeMsg(i + 1));
    assert.equal(pruneHistoricalImagesBatch(msgs, { keepRecent: 2, batchSize: 4 }), null);
  }

  // 6..9 images -> always prune exactly messages 0..3; prefix [0..5] is byte-for-byte identical!
  const out6 = pruneHistoricalImagesBatch(Array.from({ length: 6 }, (_, i) => makeMsg(i + 1)), {
    keepRecent: 2,
    batchSize: 4,
  });
  const out9 = pruneHistoricalImagesBatch(Array.from({ length: 9 }, (_, i) => makeMsg(i + 1)), {
    keepRecent: 2,
    batchSize: 4,
  });
  assert.ok(out6 && out9);
  assert.deepEqual(out9.slice(0, 6), out6);
  // Images remaining: out6 has 2, out9 has 5
  const countImgs = (arr) =>
    arr.filter((m) => m.content.some((b) => b.type === 'image')).length;
  assert.equal(countImgs(out6), 2);
  assert.equal(countImgs(out9), 5);

  // 10 images -> next epoch prunes 0..7, keeping 2 images
  const out10 = pruneHistoricalImagesBatch(Array.from({ length: 10 }, (_, i) => makeMsg(i + 1)), {
    keepRecent: 2,
    batchSize: 4,
  });
  assert.equal(countImgs(out10), 2);
});

test('eda-tools extension registers hooks cleanly and tool_result offloads oversized payloads end-to-end', () => {
  const cwd = tempWorkspace();
  resetOffloadSequenceForTest();
  try {
    const handlers = new Map();
    const tools = [];
    const mockPi = {
      on(event, fn) {
        if (!handlers.has(event)) handlers.set(event, []);
        handlers.get(event).push(fn);
      },
      registerTool(def) {
        tools.push(def);
      },
      getActiveTools() {
        return tools.map((t) => t.name);
      },
      setActiveTools() {},
    };

    const registerExt = typeof extMod.default === 'function' ? extMod.default : extMod.default?.default;
    assert.equal(typeof registerExt, 'function');
    registerExt(mockPi);

    assert.ok(handlers.has('context'));
    assert.ok(handlers.has('tool_result'));
    assert.ok(handlers.has('session_compact'));
    assert.ok(handlers.has('session_tree'));
    assert.ok(handlers.has('before_agent_start'));

    const toolResultHandler = handlers.get('tool_result')[0];
    const bigText = JSON.stringify({
      ok: true,
      method: 'sch_PrimitiveComponent.getAll',
      data: Array.from({ length: 200 }, (_, i) => ({ id: i, ref: `R${i}`, value: '10k', footprint: 'R0402' })),
    });
    const res = toolResultHandler(
      {
        type: 'tool_result',
        toolName: 'eda_query',
        toolCallId: 'call-1',
        input: {},
        content: [{ type: 'text', text: bigText }],
        isError: false,
      },
      { cwd },
    );
    assert.ok(res?.content?.[0]?.text);
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.item_count, 200);
    assert.ok(parsed._offloaded?.path?.endsWith('.yaml'));
    assert.ok(fs.existsSync(path.join(cwd, parsed._offloaded.path)));
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
