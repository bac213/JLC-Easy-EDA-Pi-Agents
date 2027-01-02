import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const offloadMod = await import('../../agent-assets/extensions/eda-tools/offload.ts');
const slimMod = await import('../../agent-assets/extensions/eda-tools/interactiveSlim.ts');
const schSlimMod = await import('../../agent-assets/extensions/eda-tools/schSlim.ts');
await import('../../agent-assets/extensions/eda-tools/schBlocks.ts');
await import('../../agent-assets/extensions/eda-tools/schScriptAgent.ts');
const extMod = await import('../../agent-assets/extensions/eda-tools/index.ts');
// Hard-require YAML parser so round-trip fidelity can NEVER be silently skipped
const yamlPkg = await import('../../protocol/node_modules/yaml/dist/index.js');
assert.equal(typeof yamlPkg?.parse, 'function', 'yaml parser must be available for round-trip verification');

const {
  compactJson,
  maybeOffloadToolText,
  pruneHistoricalImagesBatch,
  resetOffloadSequenceForTest,
  resolveTrackAThresholdBytes,
  serializeYamlWithSections,
  utf8Bytes,
  writeOffloadYaml,
} = offloadMod;

const {
  createInteractiveSlimState,
  slimInspectSelectionResult,
  slimTrialEditResult,
  slimUpdatePlanResult,
  slimVoxelResult,
} = slimMod;

const {
  clearSchSlimState,
  createSchSlimState,
  slimComponentPinsResult,
  slimDrcCheckResult,
  slimNetlistQueryResult,
  slimSchAuditResult,
  slimSchematicSummaryResult,
  slimSchPlaceResult,
} = schSlimMod;

function tempWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'eda-ctx-offload-'));
}

// Run all registered tool_result listeners in registration order (registerCotGuard observes raw
// telemetry before handleToolResultOffload transforms/offloads the result).
function createToolResultDispatcher(handlers) {
  const list = handlers.get('tool_result') ?? [];
  assert.ok(list.length >= 1, 'expected at least one tool_result handler');
  return (event, ctx) => {
    let current = event;
    let lastResult;
    for (const fn of list) {
      const res = fn(current, ctx);
      if (res !== undefined) {
        lastResult = res;
        current = { ...current, ...res };
      }
    }
    return lastResult;
  };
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

  // Hard round-trip verify with yaml parser
  const reparsed = yamlPkg.parse(res.yaml);
  assert.deepEqual(reparsed, sample);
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
    const parsed = yamlPkg.parse(yamlText);
    assert.equal(parsed.moves.length, 24);
    assert.equal(parsed.anchor.pins.length, 32);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('slimVoxelResult emits full compact baseline on map and minimal delta on subsequent plan calls', () => {
  const cwd = tempWorkspace();
  const state = createInteractiveSlimState();
  try {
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
        proposed_vias: 1,
        unresolved_count: 2,
        proposed_nets: ['ADC_I-', 'ADC_I+'],
        vias: [{ col: 12, row: 20, net: 'ADC_I+' }],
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

    // 0. P1-R4: Without cwd (cannot offload YAML), path_cells & vias MUST be preserved intact
    const raw1 = makeVoxel(null, 0);
    const noCwdSlim = slimVoxelResult(raw1, createInteractiveSlimState(), 'eda_pcb_voxel_map');
    assert.ok(Array.isArray(noCwdSlim.routing_summary.tracks));
    assert.equal(noCwdSlim.routing_summary.tracks[0].path_cells.length, 14);
    assert.deepEqual(noCwdSlim.routing_summary.vias, raw1.routing_summary.vias);
    assert.equal(noCwdSlim._offloaded, undefined);

    // 1. First voxel_map call with cwd -> offloads path_cells to YAML and emits compact baseline
    const pretty1 = utf8Bytes(JSON.stringify(raw1, null, 2));
    const slim1 = slimVoxelResult(raw1, state, 'eda_pcb_voxel_map', { cwd, sessionId: 'vox-s1' });
    assert.equal(slim1.legend_delta, undefined);
    assert.equal(slim1.legend.length, 25);
    assert.ok(slim1.symbol_guide);
    assert.ok(slim1._offloaded?.path.endsWith('.yaml'));
    assert.ok(Array.isArray(slim1.routing_summary.tracks_compact));
    assert.equal('tracks' in slim1.routing_summary, false);
    assert.deepEqual(slim1.routing_summary.vias, raw1.routing_summary.vias);
    assert.deepEqual(slim1.layers, raw1.layers); // ASCII untouched

    // 2. Subsequent voxel_plan call moving only 1 cap -> delta!
    const raw2 = makeVoxel('C82', 30);
    const slim2 = slimVoxelResult(raw2, state, 'eda_pcb_voxel_plan', { cwd, sessionId: 'vox-s1' });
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
    const slim3 = slimVoxelResult(raw2, state, 'eda_pcb_voxel_map', { cwd, sessionId: 'vox-s1' });
    assert.equal(slim3.legend_delta, undefined);
    assert.equal(slim3.legend.length, 25);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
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

test('Track B maybeOffloadToolText offloads >16KB static JSON & MCP text to YAML, skips Track A & read', () => {
  const cwd = tempWorkspace();
  resetOffloadSequenceForTest();
  try {
    // 1. Oversized eda_query (>8KB compact) -> offloaded to .yaml
    const bigQuery = {
      ok: true,
      method: 'sch_Netlist.getAll',
      data: Array.from({ length: 140 }, (_, i) => ({
        net: `SIG_BUS_NET_${i}`,
        pins: Array.from({ length: 8 }, (_, j) => `U${j + 1}.PIN_${i + 1}`),
      })),
    };
    const off1 = maybeOffloadToolText({
      cwd,
      sessionId: 'sess-trackb',
      toolName: 'eda_query',
      text: compactJson(bigQuery),
    });
    assert.ok(off1, 'expected oversized eda_query to be offloaded');
    const stub1 = JSON.parse(off1.replacementText);
    assert.equal(stub1.item_count, 140);
    assert.ok(fs.existsSync(path.join(cwd, stub1._offloaded.path)));

    // 2. Oversized eda_pcb_handoff_scan preserves PcbChatToolCard uncertain caps count + GNN prior fields
    const bigHandoff = {
      ok: true,
      detected_source: 'human_schematic',
      gnn_schematic_used: true,
      pcb: {
        total_parts: 150,
        total_nets: 90,
        decoupling_candidates: Array.from({ length: 90 }, (_, i) => ({
          ref: `C${i + 1}`,
          net: 'A3V3',
          value: '100nF',
          needs_ownership_confirm: i < 3,
          gnn_role: 'hf_decoupling',
          gnn_top_owners: [{ ic: 'U1', pin: '14', prob: 0.91 }],
          gnn_schematic_used: true,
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
    assert.equal(stub2.gnn_schematic_used, true);
    assert.equal(stub2.pcb.total_parts, 150);
    assert.equal(stub2.pcb.decoupling_candidates.filter((c) => c.needs_ownership_confirm).length, 3);
    assert.equal(stub2.pcb.decoupling_candidates[0].gnn_role, 'hf_decoupling');
    assert.equal(stub2.pcb.decoupling_candidates[0].gnn_top_owners.length, 1);

    // 3. Oversized plain-text MCP PDF read -> offloaded to .yaml
    const bigPdfText = Array.from({ length: 160 }, (_, i) => `Page 12 Line ${i + 1}: Absolute Maximum Ratings VDD = 3.6V, Imax = 500mA, Tj = -40..+125C, Tstg = -65..+150C, ESD HBM = 2kV`).join('\n');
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

    // 4. Track A tools (PCB + SCH) and built-in read are never generically offloaded by Track B
    for (const skippedTool of ['read', 'eda_pcb_voxel_plan', 'eda_sch_place', 'eda_component_pins', 'eda_netlist_query', 'eda_schematic_summary', 'eda_sch_audit', 'eda_drc_check']) {
      assert.equal(
        maybeOffloadToolText({ cwd, toolName: skippedTool, text: JSON.stringify({ big: 'x'.repeat(20000) }) }),
        null,
        `Track B must skip ${skippedTool}`,
      );
    }

    // 5. Small payload <= 8KB is untouched
    assert.equal(
      maybeOffloadToolText({ cwd, toolName: 'eda_query', text: JSON.stringify({ ok: true, total_nets: 5 }) }),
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

    const toolResultHandler = createToolResultDispatcher(handlers);
    const bigText = JSON.stringify({
      ok: true,
      method: 'sch_PrimitiveComponent.getAll',
      data: Array.from({ length: 200 }, (_, i) => ({ id: i, ref: `R${i}`, value: '10k', footprint: 'R0402', lcsc: `C${100000 + i}`, desc: 'chip resistor 10k 1% 0402' })),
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

test('tool_result intercepts built-in read on PDF binaries and redirects to pdf_reader tools', () => {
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
    registerExt(mockPi);
    const toolResultHandler = createToolResultDispatcher(handlers);

    const pdfGarbage = '%PDF-1.7\n%\u00e2\u00e3\u00cf\u00d3\n1 0 obj\n<< /Type /Catalog >>\nendobj\n\u0000\u0001\u0002binary';

    // 1) Raw binary from built-in read -> whole result replaced + flagged as error
    const raw = toolResultHandler(
      {
        type: 'tool_result',
        toolName: 'read',
        toolCallId: 'call-pdf-1',
        input: { path: '.eda-agent/datasheets/TPS5430.pdf' },
        content: [{ type: 'text', text: pdfGarbage }],
        isError: false,
      },
      { cwd },
    );
    assert.ok(raw, 'expected the PDF guard to replace the result');
    assert.equal(raw.isError, true, 'intercepted PDF read must be flagged as an error');
    assert.equal(raw.content.length, 1);
    const text = raw.content[0].text;
    assert.ok(!text.includes('endobj'), 'binary PDF body must not survive into context');
    assert.ok(text.includes('mcp__pdf_reader__read'), 'redirect must name mcp__pdf_reader__read');
    assert.ok(text.includes('mcp__pdf_reader__inspect'), 'redirect must name mcp__pdf_reader__inspect');
    assert.ok(text.includes('fetch_datasheet'), 'redirect must name fetch_datasheet');
    assert.ok(text.includes('.eda-agent/datasheets/TPS5430.pdf'), 'redirect should echo the attempted path');
    assert.equal(fs.existsSync(path.join(cwd, '.eda-agent/offload')), false, 'guard must run before offloading');

    // 2) Line-number prefixed output from read must still be detected
    const numbered = toolResultHandler(
      {
        type: 'tool_result',
        toolName: 'read',
        toolCallId: 'call-pdf-2',
        input: { path: 'datasheet.pdf' },
        content: [{ type: 'text', text: '     1\u2192%PDF-1.4\n     2\u2192%garbage' }],
        isError: false,
      },
      { cwd },
    );
    assert.ok(numbered?.isError === true, 'line-numbered PDF output must also be intercepted');

    // 3) Normal text reads stay untouched
    const plain = toolResultHandler(
      {
        type: 'tool_result',
        toolName: 'read',
        toolCallId: 'call-yaml',
        input: { path: '.eda-agent/plan.yaml' },
        content: [{ type: 'text', text: 'modules:\n  - id: power\n' }],
        isError: false,
      },
      { cwd },
    );
    assert.equal(plain, undefined, 'plain text reads must not be intercepted');

    // 4) Guard is scoped to built-in read only (MCP pdf_reader output passes through)
    const mcp = toolResultHandler(
      {
        type: 'tool_result',
        toolName: 'mcp__pdf_reader__read',
        toolCallId: 'call-mcp',
        input: {},
        content: [{ type: 'text', text: '<!-- page 1 -->\nPin Configuration\n%PDF- mentioned in prose' }],
        isError: false,
      },
      { cwd },
    );
    assert.equal(mcp, undefined, 'MCP pdf_reader results must not be intercepted');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('SCH Track A: slimSchematicSummaryResult compacts baseline, offloads big wires, and emits per-page delta safely', () => {
  const cwd = tempWorkspace();
  resetOffloadSequenceForTest();
  const state = createSchSlimState();
  try {
    const makeSummary = (extraPart, withCoords = false) => ({
      ok: true,
      page: { uuid: 'pg-led', name: 'P3_LED_Driver', schematic: 'Schematic1' },
      canvas: {
        has_sheet: true,
        page_size: 'A4',
        sheet_bbox: { minX: 0, minY: 0, maxX: 1170, maxY: 825 },
        drawable_bbox: { minX: 25, minY: 25, maxX: 1145, maxY: 800 },
        title_block_bbox: { minX: 480, minY: 25, maxX: 1145, maxY: 190 },
        recommended_main_area: { minX: 40, minY: 215, maxX: 1130, maxY: 785 },
        occupied_bbox: { minX: 60, minY: 300, maxX: 760, maxY: 780 },
      },
      counts: { parts_total: extraPart ? 21 : 20, wires: 24 },
      parts: [
        ...Array.from({ length: 20 }, (_, i) => ({
          designator: `C${20 + i}`,
          part: 'CC0805KRX7R9BB104',
          value: '100nF',
          lcsc: 'C49678',
          footprint: '0805',
          desc: '100nF ±10% 50V X7R',
          primitiveId: `pid-${i}`,
          ...(withCoords ? { x: 100 + i * 20, y: 330, rotation: 0 } : {}),
        })),
        ...(extraPart ? [extraPart] : []),
      ],
      netflags: [{ net: 'GND', count: 17, instances: Array.from({ length: 17 }, (_, i) => ({ primitiveId: `f-${i}`, x: i * 10, y: 100 })) }],
      netports: [{ name: 'BREATH_ENV', count: 1, directions: ['Netport-IN'] }],
      wires: Array.from({ length: 24 }, (_, i) => ({ primitiveId: `w-${i}`, line: [100, 200, 100, 250 + i] })),
      texts: [{ text: 'DNP: R99 兼容预留' }],
    });

    // 1. Baseline call without coords
    const raw1 = makeSummary(null, false);
    const slim1 = slimSchematicSummaryResult(raw1, state, { cwd, sessionId: 'sch-1' });
    assert.equal(slim1.parts_delta, undefined);
    assert.equal(slim1.parts_compact.length, 20);
    assert.equal(slim1.wires_count, 24);
    assert.equal(slim1.wires_sample.length, 8);
    assert.ok(slim1._offloaded?.path?.endsWith('.yaml'));
    assert.equal(slim1.texts.length, 1);

    // 2. Repeat unfiltered call after adding 1 part -> delta!
    const raw2 = makeSummary(
      { designator: 'R99', part: 'RC0402', value: '10k', lcsc: 'C25744', footprint: '0402', primitiveId: 'pid-99' },
      false,
    );
    const slim2 = slimSchematicSummaryResult(raw2, state, { cwd, sessionId: 'sch-1' });
    assert.equal(slim2.parts_delta, true);
    assert.equal(slim2.parts_added.length, 1);
    assert.ok(slim2.parts_added[0].startsWith('R99|'));
    assert.equal(slim2.parts_unchanged_count, 20);
    assert.equal(slim2.canvas.same_sheet, true);
    assert.equal(slim2.netflags_unchanged, true);

    // 3. Explicit include_coords=true after false MUST NOT return empty delta (coords must be returned!)
    const raw3 = makeSummary(null, true);
    const slim3 = slimSchematicSummaryResult(raw3, state, { cwd, sessionId: 'sch-1', includeCoords: true });
    assert.equal(slim3.parts_delta, undefined);
    assert.ok(slim3.parts_compact[0].includes('@(100,330)'));

    // 4. Filtered call never corrupts full-page delta baseline
    const filtered = slimSchematicSummaryResult(
      { ...raw3, parts: [raw3.parts[0]] },
      state,
      { cwd, sessionId: 'sch-1', filter: 'C20', includeCoords: true },
    );
    assert.equal(filtered.parts_delta, undefined);
    assert.equal(filtered.parts_compact.length, 1);

    // Next unfiltered call still diffs against the 20-part full baseline
    const slim4 = slimSchematicSummaryResult(raw3, state, { cwd, sessionId: 'sch-1', includeCoords: true });
    assert.equal(slim4.parts_delta, true);
    assert.equal(slim4.parts_unchanged_count, 20);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('SCH Track A: slimNetlistQueryResult eliminates O(N^2) GND peers and emits overview delta', () => {
  const cwd = tempWorkspace();
  resetOffloadSequenceForTest();
  const state = createSchSlimState();
  try {
    // 1. Targeted components query with O(N^2) GND connected_to bloat
    const gndPeers = Array.from({ length: 25 }, (_, i) => `C${i + 1}.2(2)`);
    const compRes = {
      ok: true,
      schematic: 'Schematic1',
      schematic_pages: ['P1_Power', 'P2_MCU'],
      total_components: 40,
      total_nets: 28,
      components_matched: 15,
      components: Array.from({ length: 15 }, (_, i) => ({
        designator: `C${i + 1}`,
        page: 'P1_Power',
        part: 'TCC0402X7R105K160AT',
        value: '1uF',
        lcsc: 'C49210445',
        footprint: '0402',
        desc: '1uF ±10% 16V',
        datasheet: 'https://item.szlcsc.com/datasheet/TCC0402X7R105K160AT/51619650.html',
        pins: [
          { pin: '1', name: '1', net: 'VBUS_5V', connected_to: ['FB1.2(2)', 'U1.1(VIN)'] },
          { pin: '2', name: '2', net: 'GND', connected_to: gndPeers },
        ],
      })),
    };
    const prettyBytes = utf8Bytes(JSON.stringify(compRes, null, 2));
    const slimComp = slimNetlistQueryResult(compRes, state, { cwd, sessionId: 'sch-nl', targeted: true });
    const slimBytes = utf8Bytes(compactJson(slimComp));
    assert.equal(slimComp.components.length, 15);
    assert.ok(slimComp.components[0].pins[1].includes('(+22)'));
    assert.equal('datasheet' in slimComp.components[0], false);
    assert.ok(slimBytes < prettyBytes * 0.25, `expected >75% reduction, got ${slimBytes} vs ${prettyBytes}`);

    // 2. Overview mode delta on repeat call
    const ov1 = {
      ok: true,
      schematic: 'Schematic1',
      schematic_pages: ['P1_Power', 'P2_MCU'],
      total_components: 40,
      total_nets: 2,
      named_nets_shown: 2,
      named_nets: [
        { net: 'GND', pin_count: 25, cross_page: true, pages: ['P1_Power', 'P2_MCU'], active_sample: ['U1.GND'] },
        { net: 'VBUS_5V', pin_count: 4, cross_page: false, pages: ['P1_Power'], active_sample: ['U1.VIN'] },
      ],
    };
    const sOv1 = slimNetlistQueryResult(ov1, state, { cwd, sessionId: 'sch-nl', targeted: false });
    assert.equal(sOv1.nets_delta, undefined);
    assert.equal(sOv1.named_nets_compact.length, 2);

    const ov2 = {
      ...ov1,
      total_nets: 3,
      named_nets_shown: 3,
      named_nets: [
        ...ov1.named_nets,
        { net: '3V3', pin_count: 6, cross_page: true, pages: ['P1_Power', 'P2_MCU'], active_sample: ['U1.OUT'] },
      ],
    };
    const sOv2 = slimNetlistQueryResult(ov2, state, { cwd, sessionId: 'sch-nl', targeted: false });
    assert.equal(sOv2.nets_delta, true);
    assert.equal(sOv2.nets_added.length, 1);
    assert.ok(sOv2.nets_added[0].startsWith('3V3('));
    assert.equal(sOv2.nets_unchanged_count, 2);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('SCH Track A: slimComponentPinsResult compacts pin objects losslessly by >75%', () => {
  const raw = {
    ok: true,
    page: 'CODER_LDO',
    via: 'source_no_tab_switch',
    count: 1,
    components: [
      {
        designator: 'U1',
        primitiveId: 'pid-u1',
        x: 500,
        y: 600,
        rotation: 0,
        body_bbox: { minX: 460, minY: 540, maxX: 540, maxY: 660 },
        pin_count: 16,
        pins: Array.from({ length: 16 }, (_, i) => ({
          number: String(i + 1),
          name: i === 0 ? 'GND' : i === 1 ? '2' : `IO${i}`,
          x: 450,
          y: 650 - i * 10,
          rotation: 180,
          net: i === 0 ? 'GND' : i === 1 ? '' : `NET_${i}`,
          noConnected: i === 1,
          primitiveId: `pin-prim-${i}`,
        })),
      },
    ],
  };
  const prettyBytes = utf8Bytes(JSON.stringify(raw, null, 2));
  const slim = slimComponentPinsResult(raw);
  const slimBytes = utf8Bytes(compactJson(slim));
  assert.equal(slim.components[0].pins[0], '1(GND)@(450,650,180°)=GND');
  assert.equal(slim.components[0].pins[1], '2@(450,640,180°) NC');
  assert.ok(slimBytes < prettyBytes * 0.25, `expected >75% reduction, got ${slimBytes} vs ${prettyBytes}`);
});

test('SCH Track A: slimSchAuditResult & slimDrcCheckResult strip empty arrays, collapse clean cluster refs, and delta unchanged DRC', () => {
  const cwd = tempWorkspace();
  const state = createSchSlimState();
  try {
    const rawAudit = {
      ok: true,
      scope: 'page',
      pages_audited: 1,
      summary: { drc_errors: 0, drc_warnings: 2, blueprint_hard_issues: 0 },
      pages: [
        {
          page: 'P3_LED_Driver',
          page_uuid: 'pg-3',
          geometry: {
            sheet_size: 'A4',
            drawable_bbox: { minX: 25, minY: 25, maxX: 1145, maxY: 800 },
            title_block_bbox: { minX: 480, minY: 25, maxX: 1145, maxY: 190 },
            occupied_bbox: { minX: 48, minY: 231, maxX: 992, maxY: 810 },
            sheet_overflow: false,
            cluster_count: 1,
            clusters: [
              {
                id: 'T3-led',
                title: 'LED Driver',
                refs: Array.from({ length: 40 }, (_, i) => `R${i + 1}`),
              },
            ],
            out_of_sheet: [],
            off_grid: [],
            cluster_spacing_issues: [],
            component_warnings: [],
            orphan_wire_ids: [],
            orphan_rect_ids: [],
            bridge_wire_warnings: [],
            style_warnings: [],
          },
        },
      ],
      electrical: {
        drc: {
          ok: true,
          status: '不通过',
          passed: false,
          strict: true,
          summary: '不通过（0 类错误，2 类警告）',
          error_count: 0,
          warning_count: 2,
          errors: [],
          warnings: [
            { rule: 'ONENETNAME', count: 2, items: [{ page: 'P1', name: '$1N1', primitiveId: 'a' }, { page: 'P1', name: '$1N2', primitiveId: 'b' }] },
          ],
        },
        dangling_ports: [],
        single_pin_nets: [],
        blueprint_diff: { modules_checked: 1, missing_components: [], dnp_mismatches: [], net_issues: [] },
      },
    };

    const a1 = slimSchAuditResult(rawAudit, state, { cwd, sessionId: 'aud-1' });
    assert.equal('out_of_sheet' in a1.pages[0].geometry, false);
    assert.equal(a1.pages[0].geometry.clusters[0].ref_count, 40);
    assert.equal('refs' in a1.pages[0].geometry.clusters[0], false);
    assert.ok(a1.electrical.drc.warnings[0].includes('ONENETNAME(×2): [P1]$1N1,$1N2'));

    // Second audit with same DRC & blueprint_diff -> collapsed to unchanged!
    const a2 = slimSchAuditResult(rawAudit, state, { cwd, sessionId: 'aud-1' });
    assert.equal(a2.electrical.drc.unchanged, true);
    assert.equal(a2.electrical.blueprint_diff.unchanged, true);
    assert.equal('drawable_bbox' in a2.pages[0].geometry, false);

    // Clearing state resets delta baseline cleanly
    clearSchSlimState(state);
    const a3 = slimSchAuditResult(rawAudit, state, { cwd, sessionId: 'aud-1' });
    assert.equal(a3.electrical.drc.unchanged, undefined);

    // Standalone eda_drc_check slimmer
    const drcSlim = slimDrcCheckResult(rawAudit.electrical.drc);
    assert.equal(drcSlim.error_count, 0);
    assert.equal(drcSlim.warnings.length, 1);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('SCH Track A: slimSchPlaceResult offloads >12 preview symbols to YAML and preserves live placement pins', () => {
  const cwd = tempWorkspace();
  resetOffloadSequenceForTest();
  const state = createSchSlimState();
  try {
    const preview = {
      ok: true,
      preview_only: true,
      page: 'P3_LED_Driver',
      canvas: { page_size: 'A4' },
      suggested_start: { x: 160, y: 550 },
      symbols: Array.from({ length: 30 }, (_, i) => ({
        ref: `R${i + 1}`,
        lcsc: 'C25744',
        eda_device_uuid: '75cbdbdf816a45198c98a5e73665ef28',
        geometry: {
          body_size: '20x10',
          full_size: '40x10',
          body_bbox: [-10, -5, 10, 5],
          full_bbox: [-20, -5, 20, 5],
          pins_by_side: { left: ['1:1@(-20,0)'], right: ['2:2@(20,0)'] },
        },
      })),
      tip: '快落笔提示',
    };
    const slimPreview = slimSchPlaceResult(preview, state, { cwd, sessionId: 'place-1' });
    assert.equal(slimPreview.symbols_total, 30);
    assert.equal(slimPreview.symbols.length, 10);
    assert.equal(slimPreview.remaining_refs.length, 20);
    assert.equal('eda_device_uuid' in slimPreview.symbols[0], false);
    assert.ok(slimPreview._offloaded?.path?.endsWith('.yaml'));
    assert.ok(fs.existsSync(path.join(cwd, slimPreview._offloaded.path)));

    // Actual placement preserves live pins & canvas_occupancy verbatim, drops repeated tip
    const placed = {
      ok: true,
      page: 'P3_LED_Driver',
      placed_count: 2,
      placed: [{ ref: 'U5', pins: ['1(GND)@(150,415,180°)'] }],
      canvas_occupancy: { occupied_bbox: [100, 300, 300, 500] },
      tip: '重复提示',
    };
    const slimPlaced = slimSchPlaceResult(placed, state, { cwd, sessionId: 'place-1' });
    assert.equal(slimPlaced.placed, placed.placed);
    assert.deepEqual(slimPlaced.canvas_occupancy, placed.canvas_occupancy);
    // Actual placement gets its own first-time tip even if preview_only ran before!
    assert.equal(slimPlaced.tip, '重复提示');
    const slimPlaced2 = slimSchPlaceResult(placed, state, { cwd, sessionId: 'place-1' });
    assert.equal('tip' in slimPlaced2, false);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

// =========================================================================
// CODEX REVIEW P1 & P2 REGRESSION SUITE
// =========================================================================

test('P1-01: YAML 1.2 round-trip preserves tricky scalars, comments, numbers, newlines, CRLF, control chars, and empty {}', () => {
  const torture = {
    comment_space: 'VCC #1',
    dot_trailing: '1.',
    dot_leading: '.5',
    plus_dot: '+.1',
    sci_dot: '1.e3',
    just_nl: '\n',
    multi_nl: '\n\n',
    trailing_two_nl: 'a\n\n',
    trailing_one_nl: 'a\n',
    no_trailing_nl: 'a\nb',
    crlf: 'a\r\nb',
    bell_ctrl: 'line1\x07\nline2',
    flow_comment_arr: ['GND #0', 'VCC', '1.', '.5', 'a: b'],
    leading_space_block: '    col0\n  col1\n',
    nested_empty: {},
    empty_arr: [],
  };

  const res = serializeYamlWithSections(torture, {
    toolName: 'torture_test',
    originalBytes: 512,
    generatedAt: '2026-12-17T00:00:00.000Z',
  });
  const parsed = yamlPkg.parse(res.yaml);
  assert.deepEqual(parsed, torture);

  // Top-level empty object must parse back to {} (NOT null!)
  const emptyRes = serializeYamlWithSections({}, {
    toolName: 'empty_obj',
    originalBytes: 2,
    generatedAt: '2026-12-17T00:00:00.000Z',
  });
  assert.deepEqual(yamlPkg.parse(emptyRes.yaml), {});
});

test('P1-02: Header escaping handles newline keys and keeps exact 1-based section lines + sections_total/omitted', () => {
  const input = {
    'AA\nBB': true,
    x: 1,
  };
  const res = serializeYamlWithSections(input, {
    toolName: 'bad\ntool',
    originalBytes: 30,
    generatedAt: '2026-12-17\n00:00Z',
  });
  const parsed = yamlPkg.parse(res.yaml);
  assert.deepEqual(parsed, input);
  assert.equal('BB' in parsed, false);

  const lines = res.yaml.split('\n');
  const secX = res.sections.find((s) => s.key === 'x');
  assert.ok(secX);
  assert.equal(lines[secX.start_line - 1], 'x: 1');

  // >20 sections exposes sections_total & sections_omitted in receipt
  const cwd = tempWorkspace();
  try {
    const many = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`sec_${i}`, { a: i, b: i + 1, c: i + 2 }]));
    const receipt = writeOffloadYaml({ cwd, sessionId: 's-many', toolName: 'eda_query', data: many, originalBytes: 1000 });
    assert.ok(receipt);
    assert.equal(receipt.sections_total, 25);
    assert.equal(receipt.sections.length, 12);
    assert.equal(receipt.sections_omitted, 13);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('P1-03 & P2-07: Immutable snapshots survive sequence resets and sanitize .., CON, and Chinese session IDs safely', () => {
  const cwd = tempWorkspace();
  try {
    resetOffloadSequenceForTest();
    const r1 = writeOffloadYaml({ cwd, sessionId: 'same-sess', toolName: 'eda_query', data: { step: 1 }, originalBytes: 100 });
    // Simulate process restart / sequence reset with different data
    resetOffloadSequenceForTest();
    const r2 = writeOffloadYaml({ cwd, sessionId: 'same-sess', toolName: 'eda_query', data: { step: 2 }, originalBytes: 100 });
    assert.ok(r1 && r2);
    assert.notEqual(r1.path, r2.path);
    assert.deepEqual(yamlPkg.parse(fs.readFileSync(path.join(cwd, r1.path), 'utf8')), { step: 1 });
    assert.deepEqual(yamlPkg.parse(fs.readFileSync(path.join(cwd, r2.path), 'utf8')), { step: 2 });

    // Path traversal / Windows reserved names / distinct Chinese IDs stay inside .eda-agent/offload/
    const rDots = writeOffloadYaml({ cwd, sessionId: '..', toolName: 'demo', data: { a: 1 }, originalBytes: 10 });
    const rCon = writeOffloadYaml({ cwd, sessionId: 'CON', toolName: 'demo', data: { a: 2 }, originalBytes: 10 });
    const rZh1 = writeOffloadYaml({ cwd, sessionId: '原理图会话一', toolName: 'demo', data: { a: 3 }, originalBytes: 10 });
    const rZh2 = writeOffloadYaml({ cwd, sessionId: '原理图会话二', toolName: 'demo', data: { a: 4 }, originalBytes: 10 });
    assert.ok(rDots && rCon && rZh1 && rZh2);
    for (const r of [rDots, rCon, rZh1, rZh2]) {
      assert.ok(r.path.startsWith('.eda-agent/offload/'), `unexpected path: ${r.path}`);
      assert.ok(!r.path.includes('/../'));
    }
    assert.ok(!/\/CON\//i.test(rCon.path));
    assert.notEqual(path.dirname(rZh1.path), path.dirname(rZh2.path));
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('P1-04 & P1-05 & P1-06: SCH summary/netlist handle limit, bidirectional coords, empty clear, and lossless hashes', () => {
  const cwd = tempWorkspace();
  const state = createSchSlimState();
  try {
    // 1. Summary: limit shrink MUST NOT report false parts_removed
    const makeParts = (n, withCoords = false) =>
      Array.from({ length: n }, (_, i) => ({
        designator: `R${i}`,
        value: '10k',
        part: `PART_${i}`,
        footprint: '0402',
        primitiveId: `p-${i}`,
        ...(withCoords ? { x: 100 + i * 10, y: 200 } : {}),
      }));

    const full15 = {
      ok: true,
      page: { uuid: 'pg-1', name: 'P1', schematic: 'S1' },
      counts: { parts_total: 15 },
      parts: makeParts(15, true),
      netflags: [{ net: 'GND', count: 3 }],
      netports: [{ name: 'TX', count: 1 }],
    };
    const b1 = slimSchematicSummaryResult(full15, state, { cwd, sessionId: 's', includeCoords: true, limit: 15 });
    assert.equal(b1.parts_delta, undefined);

    // Shrinking limit to 10 (partial result) -> fresh partial baseline, ZERO false parts_removed
    const partial10 = { ...full15, parts: makeParts(10, true) };
    const b2 = slimSchematicSummaryResult(partial10, state, { cwd, sessionId: 's', includeCoords: true, limit: 10 });
    assert.equal(b2.parts_delta, undefined);
    assert.equal(b2.partial, true);

    // Reverse coordinate flip true -> false -> fresh baseline, ZERO false parts_changed
    const noCoords15 = { ...full15, parts: makeParts(15, false) };
    const b3 = slimSchematicSummaryResult(noCoords15, state, { cwd, sessionId: 's', includeCoords: false, limit: 15 });
    assert.equal(b3.parts_delta, undefined);
    assert.equal(b3.parts_compact.length, 15);

    // Empty page updates baseline & explicit [] clear for netflags/netports!
    const emptyPage = { ...noCoords15, counts: { parts_total: 0 }, parts: [], netflags: [], netports: [] };
    const b4 = slimSchematicSummaryResult(emptyPage, state, { cwd, sessionId: 's', includeCoords: false, limit: 15 });
    assert.equal(b4.parts_delta, true);
    assert.equal(b4.parts_removed.length, 15);
    assert.deepEqual(b4.netflags, []);
    assert.deepEqual(b4.netports, []);

    // Re-adding R0 after empty page -> parts_added (NOT parts_unchanged_count: 1!)
    const readded = { ...noCoords15, counts: { parts_total: 1 }, parts: makeParts(1, false), netflags: [], netports: [] };
    const b5 = slimSchematicSummaryResult(readded, state, { cwd, sessionId: 's', includeCoords: false, limit: 15 });
    assert.equal(b5.parts_delta, true);
    assert.equal(b5.parts_added.length, 1);
    assert.equal(b5.parts_unchanged_count, 0);

    // 2. Netlist: 7th pin change + single-page migration A->B + limit shrink + detail='full'
    const nl1 = {
      ok: true,
      schematic: 'S1',
      schematic_pages: ['A', 'B'],
      total_nets: 1,
      named_nets_shown: 1,
      named_nets: [{ net: 'SIG', pin_count: 7, cross_page: false, pages: ['A'], active_sample: ['U1.1', 'U1.2', 'U1.3', 'U1.4', 'U1.5', 'U1.6', 'U1.7'] }],
    };
    slimNetlistQueryResult(nl1, state, { cwd, sessionId: 's', targeted: false, limit: 40 });
    const nl2 = {
      ...nl1,
      named_nets: [{ net: 'SIG', pin_count: 7, cross_page: false, pages: ['B'], active_sample: ['U1.1', 'U1.2', 'U1.3', 'U1.4', 'U1.5', 'U1.6', 'U2.9'] }],
    };
    const rNl2 = slimNetlistQueryResult(nl2, state, { cwd, sessionId: 's', targeted: false, limit: 40 });
    assert.equal(rNl2.nets_delta, true);
    assert.equal(rNl2.nets_changed.length, 1);
    assert.equal(rNl2.nets_unchanged_count, 0);

    // detail="full" MUST NOT truncate 15 peers to 12
    const compFull = {
      ok: true,
      schematic: 'S1',
      components: [{
        designator: 'U1',
        page: 'A',
        value: 'MCU',
        pins: [{ pin: '1', name: 'GND', net: 'GND', connected_to: Array.from({ length: 15 }, (_, i) => `C${i}.2`) }],
      }],
    };
    const rFull = slimNetlistQueryResult(compFull, state, { cwd, sessionId: 's', targeted: true, detail: 'full' });
    assert.ok(rFull.components[0].pins[0].includes('C14.2'));
    assert.ok(!rFull.components[0].pins[0].includes('(+'));
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('P1-06 & P1-08: DRC 11th error change breaks unchanged, and malformed HTTP 200 DRC is never treated as 0 errors', () => {
  const cwd = tempWorkspace();
  const state = createSchSlimState();
  try {
    const makeAuditWith11Errors = (eleventhName) => ({
      ok: true,
      scope: 'page',
      pages_audited: 1,
      pages: [{ page: 'P1', page_uuid: 'u1', geometry: { sheet_size: 'A4', clusters: [] } }],
      electrical: {
        drc: {
          ok: true,
          passed: false,
          error_count: 11,
          warning_count: 0,
          errors: [{
            rule: 'UNCONNECTED',
            count: 11,
            items: [
              ...Array.from({ length: 10 }, (_, i) => ({ page: 'P1', name: `N${i}`, primitiveId: `id-${i}` })),
              { page: 'P1', name: eleventhName, primitiveId: 'id-10' },
            ],
          }],
          warnings: [],
        },
      },
    });
    const r1 = slimSchAuditResult(makeAuditWith11Errors('U1'), state, { cwd, sessionId: 'drc-s' });
    assert.ok(r1.electrical.drc.errors[0].includes('U1#id-10')); // All 11 errors preserved!

    const r2 = slimSchAuditResult(makeAuditWith11Errors('U2'), state, { cwd, sessionId: 'drc-s' });
    assert.equal(r2.electrical.drc.unchanged, undefined);
    assert.ok(r2.electrical.drc.errors[0].includes('U2#id-10'));

    // Non-JSON HTTP 200 from postJson() MUST NOT produce error_count: 0
    const badDrc = slimDrcCheckResult({ ok: true, status: 200, raw: '<html>502 Bad Gateway</html>' });
    assert.equal(badDrc.ok, false);
    assert.equal(badDrc.drc_invalid_response, true);
    assert.equal(badDrc.error_count, undefined);
    assert.equal(badDrc.raw, '<html>502 Bad Gateway</html>');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('P1-05 & P1-06 & P2-03: PCB multiset degradation diff, 180-deg voxel rotation, coord_convention change, and empty clear', () => {
  // 1. Multiset degradation diff: 2 identical degradations -> 1 MUST NOT be unchanged!
  const dup = { code: 'x', severity: 'blocker', summary: 'same issue' };
  const trialSlim = slimTrialEditResult({
    ok: true,
    degradations_before: [dup, dup],
    degradations_after: [dup],
  });
  assert.equal(trialSlim.degradations_unchanged, undefined);
  assert.equal(trialSlim.degradations_diff.resolved.length, 1);
  assert.equal(trialSlim.degradations_after.length, 1);

  // 2. Voxel: 180-deg rotation with identical bbox + empty via_pockets clear + coord_convention change
  const state = createInteractiveSlimState();
  const baseVoxel = {
    ok: true,
    ticket: 'tkt-rot',
    grid_meta: { cell_mm: 0.5, cols: 20, rows: 20, origin_mm: [0, 0], top_y_mm: 10, coord_convention: 'v1' },
    symbol_guide: 'g1',
    legend: [{ symbol: 'A', ref: 'C1', layer: 1, rotation: 0, col_range: [5, 7], row_range: [5, 7], center_cell: [6, 6] }],
    trace_legend: [{ symbol: '-', net: 'N1', layers: [1] }],
    via_pockets: [{ col: 1, row: 2 }],
    layers: [],
  };
  slimVoxelResult(baseVoxel, state, 'eda_pcb_voxel_map');

  // Rotate C1 by 180 deg (same bbox/center) and clear via_pockets/trace_legend -> MUST report change & explicit []
  const rotVoxel = {
    ...baseVoxel,
    legend: [{ symbol: 'A', ref: 'C1', layer: 1, rotation: 180, col_range: [5, 7], row_range: [5, 7], center_cell: [6, 6] }],
    trace_legend: [],
    via_pockets: [],
  };
  const rRot = slimVoxelResult(rotVoxel, state, 'eda_pcb_voxel_plan');
  assert.equal(rRot.legend_delta, true);
  assert.equal(rRot.legend_changed.length, 1);
  assert.ok(rRot.legend_changed[0].includes('rot180'));
  assert.deepEqual(rRot.trace_legend, []);
  assert.deepEqual(rRot.via_pockets, []);

  // Changing coord_convention invalidates gridSig -> full baseline
  const convVoxel = { ...rotVoxel, grid_meta: { ...rotVoxel.grid_meta, coord_convention: 'v2' } };
  const rConv = slimVoxelResult(convVoxel, state, 'eda_pcb_voxel_plan');
  assert.equal(rConv.legend_delta, undefined);
  assert.equal(rConv.grid_meta.coord_convention, 'v2');
});

test('P1-07: Write failure (unavailable cwd) falls back to lossless compact data instead of silently truncating', () => {
  // Use an impossible path (file as directory) to force writeOffloadYaml failure
  const tmpDir = tempWorkspace();
  const blockingFile = path.join(tmpDir, 'not-a-dir');
  fs.writeFileSync(blockingFile, 'x');
  try {
    // SCH summary with 16 wires & 14 texts must keep all 16 wires and 14 texts when offload fails
    const schState = createSchSlimState();
    const rawSch = {
      ok: true,
      page: { uuid: 'p1', name: 'P1' },
      parts: [{ designator: 'R1', value: '10k', primitiveId: '1' }],
      wires: Array.from({ length: 16 }, (_, i) => ({ primitiveId: `w${i}`, line: [0, i, 10, i] })),
      texts: Array.from({ length: 14 }, (_, i) => ({ text: `note ${i}` })),
    };
    const slimSch = slimSchematicSummaryResult(rawSch, schState, { cwd: blockingFile, sessionId: 'fail' });
    assert.equal(slimSch._offloaded, undefined);
    assert.equal(slimSch.wires_compact.length, 16);
    assert.equal(slimSch.texts.length, 14);

    // PCB inspect with pads & >24 pins must fall back to full meta when offload fails
    const rawInspect = {
      ok: true,
      anchor: { ref: 'U1', pins: Array.from({ length: 30 }, (_, i) => ({ pin: String(i), net: 'N' })) },
      moves: [{ ref: 'C1', pads: [{ pin: '1', net: 'A' }] }],
    };
    const slimIns = slimInspectSelectionResult(rawInspect, { cwd: blockingFile, sessionId: 'fail' });
    assert.equal(slimIns._offloaded, undefined);
    assert.equal(slimIns.moves[0].pads.length, 1);
    assert.equal(slimIns.anchor.pins.length, 30);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1-08 & P1-09 & P1-10 & P2-04 & P2-06: Track B error semantics, blocker preservation, no orphan YAML, multi-block ordering, and structuredContent', () => {
  const cwd = tempWorkspace();
  resetOffloadSequenceForTest();
  try {
    // 1. P1-08: isError=true with structured error object MUST emit ok: false & preserve error
    const bigErr = JSON.stringify({ error: { code: 'E_FAIL', message: 'boom' }, data: 'x'.repeat(30000) });
    const offErr = maybeOffloadToolText({ cwd, sessionId: 'tb', toolName: 'eda_query', text: bigErr, isError: true });
    assert.ok(offErr);
    const errStub = JSON.parse(offErr.replacementText);
    assert.equal(errStub.ok, false);
    assert.equal(errStub.error.code, 'E_FAIL');
    assert.equal(errStub.error.message, 'boom');

    // 2. P1-10: blocker at index 13 in eda_pcb_floorplan_preview MUST surface in issues & blocker_count
    const bigFloorplan = {
      ok: true,
      zone_count: 4,
      anchor_count: 6,
      issues: [
        ...Array.from({ length: 12 }, (_, i) => ({ severity: 'warn', code: `w${i}`, summary: `warn ${i} ` + 'z'.repeat(1500) })),
        { severity: 'blocker', code: 'b13', summary: 'CRITICAL OVERLAP BLOCKER #13' },
      ],
    };
    const offFp = maybeOffloadToolText({ cwd, sessionId: 'tb', toolName: 'eda_pcb_floorplan_preview', text: compactJson(bigFloorplan) });
    assert.ok(offFp);
    const fpStub = JSON.parse(offFp.replacementText);
    assert.equal(fpStub.blocker_count, 1);
    assert.equal(fpStub.warning_count, 12);
    assert.equal(fpStub.issues_total, 13);
    assert.ok(fpStub.issues.some((i) => i.code === 'b13'));

    // 3. P2-06: Pretty JSON > 16KB that compacts below 16KB gets compacted WITHOUT creating any YAML file!
    const offloadDirBefore = fs.existsSync(path.join(cwd, '.eda-agent', 'offload'))
      ? fs.readdirSync(path.join(cwd, '.eda-agent', 'offload'), { recursive: true }).length
      : 0;
    const prettySmall = JSON.stringify({ ok: true, items: Array.from({ length: 60 }, (_, i) => ({ a: i, b: [1, 2, 3, 4] })) }, null, 10);
    assert.ok(prettySmall.length > 16384);
    const compactOnly = maybeOffloadToolText({ cwd, sessionId: 'tb', toolName: 'eda_query', text: prettySmall });
    assert.ok(compactOnly);
    assert.equal(compactOnly.compactedOnly, true);
    assert.equal(compactOnly.receipt, undefined);
    const offloadDirAfter = fs.existsSync(path.join(cwd, '.eda-agent', 'offload'))
      ? fs.readdirSync(path.join(cwd, '.eda-agent', 'offload'), { recursive: true }).length
      : 0;
    assert.equal(offloadDirAfter, offloadDirBefore);

    // 4. P1-09 & P2-04 & P2-05: End-to-end tool_result hook checks:
    const handlers = new Map();
    const mockPi = {
      on(event, fn) {
        if (!handlers.has(event)) handlers.set(event, []);
        handlers.get(event).push(fn);
      },
      registerTool() {},
      getActiveTools: () => [],
      setActiveTools() {},
    };
    const registerExt = typeof extMod.default === 'function' ? extMod.default : extMod.default?.default;
    registerExt(mockPi);
    // Verify fork/switch/start lifecycle hooks are registered (P2-01)
    assert.ok(handlers.has('session_start'));
    assert.ok(handlers.has('session_before_switch'));
    assert.ok(handlers.has('session_before_fork'));

    const toolResultHook = createToolResultDispatcher(handlers);

    // 4a. P1-09: Huge 3x140-pin eda_sch_place result MUST NOT be clobbered by tool_result hook
    const hugePlace = JSON.stringify({
      ok: true,
      page: 'P1',
      placed_count: 3,
      placed: Array.from({ length: 3 }, (_, i) => ({
        ref: `U${i}`,
        pins: Array.from({ length: 140 }, (_, p) => `${p}(P${p})@(100,${p * 10},0°)`),
      })),
    });
    assert.ok(hugePlace.length > 10000);
    assert.equal(
      toolResultHook({ type: 'tool_result', toolName: 'eda_sch_place', toolCallId: 'c-place', input: {}, content: [{ type: 'text', text: hugePlace }], isError: false }, { cwd }),
      undefined,
    );

    // 4b. P2-04: Mixed [textA, imgA, textB, imgB] preserves interleaving order AND existing _offloaded skips double-offload
    const interleaved = toolResultHook(
      {
        type: 'tool_result',
        toolName: 'mcp__pdf_reader__read',
        toolCallId: 'c-mix',
        input: {},
        content: [
          { type: 'text', text: 'short caption A' },
          { type: 'image', data: 'IMG_A', mimeType: 'image/png' },
          { type: 'text', text: 'Long page B text: ' + 'detail '.repeat(3000) },
          { type: 'image', data: 'IMG_B', mimeType: 'image/png' },
        ],
        isError: false,
      },
      { cwd },
    );
    assert.ok(interleaved?.content);
    assert.equal(interleaved.content.length, 4);
    assert.equal(interleaved.content[0].text, 'short caption A');
    assert.equal(interleaved.content[1].type, 'image');
    assert.equal(interleaved.content[1].data, 'IMG_A');
    assert.ok(JSON.parse(interleaved.content[2].text)._offloaded.path.endsWith('.yaml'));
    assert.equal(interleaved.content[3].type, 'image');
    assert.equal(interleaved.content[3].data, 'IMG_B');

    // Already offloaded block + trailing text block MUST NOT double-offload
    const alreadyOff = toolResultHook(
      {
        type: 'tool_result',
        toolName: 'eda_query',
        toolCallId: 'c-dup',
        input: {},
        content: [
          { type: 'text', text: '{"ok":true,"_offloaded":{"path":".eda-agent/offload/x/1.yaml"}}' },
          { type: 'text', text: 'x'.repeat(20000) },
        ],
        isError: false,
      },
      { cwd },
    );
    assert.equal(alreadyOff, undefined);

    // 4c. P2-05: Oversized MCP structuredContent with short text gets offloaded cleanly
    const scRes = toolResultHook(
      {
        type: 'tool_result',
        toolName: 'mcp__custom__query',
        toolCallId: 'c-sc',
        input: {},
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { items: Array.from({ length: 300 }, (_, i) => ({ id: i, desc: 'payload_data_' + i + '_' + 'p'.repeat(40) })) },
        isError: false,
      },
      { cwd },
    );
    assert.ok(scRes?.content?.length === 2);
    assert.ok(JSON.parse(scRes.content[1].text)._offloaded.path.endsWith('.yaml'));
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('P2-09: pruneHistoricalImagesBatch enforces total image block cap and dynamic path-aware placeholder', () => {
  // 5 messages x 12 images = 60 images MUST trigger pruning even though msg count (5) < keep(2)+batch(4)
  const msgs = Array.from({ length: 5 }, (_, i) => ({
    role: 'toolResult',
    toolName: 'mcp__pdf_reader__inspect',
    content: [
      { type: 'text', text: i === 0 ? '{"ok":true,"local_path":"/tmp/p1.png"}' : '{"ok":true}' },
      ...Array.from({ length: 12 }, (_, j) => ({ type: 'image', data: `img-${i}-${j}`, mimeType: 'image/png' })),
    ],
  }));
  const pruned = pruneHistoricalImagesBatch(msgs, { keepRecent: 2, batchSize: 4 });
  assert.ok(pruned);
  const remainingImages = pruned.reduce(
    (sum, m) => sum + m.content.filter((b) => b.type === 'image').length,
    0,
  );
  assert.equal(remainingImages, 12); // Kept only newest message (12 imgs <= cap 12)
  assert.ok(pruned[0].content[1].text.includes('本地路径已保留'));
  assert.ok(!pruned[1].content[1].text.includes('本地路径已保留'));
});

// =============================================================================
// Codex Round 2 Re-Review Regression Tests (P1-R1..R5, P2-R1..R6)
// =============================================================================

test('P1-R1: DRC failure responses and contradictory payloads never collapse to ok:true / 0 errors or unchanged', async () => {
  // 1. Direct slimDrcCheckResult rejections
  const failureCases = [
    { error: 'timeout', errors: [] },
    { passed: false, error: 'timeout', errors: [] },
    { passed: true, error_count: 1, errors: [{ rule: 'x', page: 'P1', name: 'U1' }] },
    { error_count: -1, errors: [] },
    { passed: true, errors: null },
    { ok: false, errors: [], error: 'bridge offline' },
  ];
  for (const raw of failureCases) {
    const slim = slimDrcCheckResult(raw);
    assert.equal(slim.ok, false, `must not report ok:true for ${JSON.stringify(raw)}`);
    assert.ok(
      slim.drc_execution_failed === true || slim.drc_invalid_response === true,
      `must flag execution_failed or invalid_response for ${JSON.stringify(raw)}`,
    );
    assert.notEqual(slim.error_count, 0, `must not synthesize 0 error_count for ${JSON.stringify(raw)}`);
  }
  assert.equal(slimDrcCheckResult({ error: 'timeout', errors: [] }).error_count, undefined);

  // 2. End-to-end eda_drc_check tool sets isError:true on { error: "timeout", errors: [] }
  const registerExt = typeof extMod.default === 'function' ? extMod.default : extMod.default?.default;
  const tools = new Map();
  const mockPi = {
    on() {},
    registerTool(def) { tools.set(def.name, def); },
    getActiveTools() { return []; },
    setActiveTools() {},
  };
  registerExt(mockPi);
  const drcTool = tools.get('eda_drc_check');
  assert.ok(drcTool);

  const origFetch = globalThis.fetch;
  const cwd = tempWorkspace();
  try {
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ error: 'timeout', errors: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const res = await drcTool.execute('tc-drc-1', { strict: false }, undefined, undefined, {
      cwd,
      sessionManager: { getSessionId: () => 'drc-err-sess' },
    });
    assert.equal(res.isError, true);
    const body = JSON.parse(res.content[0].text);
    assert.equal(body.ok, false);
    assert.equal(body.error, 'timeout');
    assert.equal(body.drc_execution_failed, true);
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(cwd, { recursive: true, force: true });
  }

  // 3. Consecutive slimSchAuditResult with nested failed DRC MUST NOT collapse 2nd call to unchanged:true
  const auditState = createSchSlimState();
  const makeAuditWithFailedDrc = () => ({
    ok: true,
    scope: 'page',
    pages: [{ page: 'P1' }],
    electrical: {
      drc: {
        ok: false,
        errors: [],
        error: 'timeout',
      },
    },
  });
  const a1 = slimSchAuditResult(makeAuditWithFailedDrc(), auditState, { cwd: '' });
  assert.equal(a1.electrical.drc.ok, false);
  assert.equal(a1.electrical.drc.error, 'timeout');
  assert.equal(a1.electrical.drc.drc_execution_failed, true);

  const a2 = slimSchAuditResult(makeAuditWithFailedDrc(), auditState, { cwd: '' });
  assert.equal(a2.electrical.drc.unchanged, undefined, 'failed DRC must NEVER be folded to unchanged:true');
  assert.equal(a2.electrical.drc.ok, false);
  assert.equal(a2.electrical.drc.error, 'timeout');
  assert.equal(a2.electrical.drc.drc_execution_failed, true);
});

test('P1-R2: Default limit normalization prevents false deletions on 40-of-80 netlist windows and 120-part summaries', () => {
  // 1. Netlist overview with omitted limit (defaults to 40) when total_nets=80
  const netState = createSchSlimState();
  const makeNetWindow = (start) => ({
    ok: true,
    mode: 'overview',
    total_nets: 80,
    named_nets_shown: 40,
    named_nets: Array.from({ length: 40 }, (_, i) => ({
      net: `N${start + i}`,
      pin_count: 2,
      pages: ['P1'],
      sample: [`U1.${i + 1}`, `R${i + 1}.1`],
    })),
  });
  const n1 = slimNetlistQueryResult(makeNetWindow(0), netState, { includeAutoNets: false });
  assert.equal(n1.partial, true);
  assert.equal(n1.nets_delta, undefined);

  const n2 = slimNetlistQueryResult(makeNetWindow(1), netState, { includeAutoNets: false });
  assert.equal(n2.partial, true);
  assert.equal(n2.nets_delta, undefined, 'default-capped netlist window must NOT emit fake delta/deletions');
  assert.equal(n2.nets_removed, undefined);

  // 2. SCH summary with omitted limit (defaults to 120) when 120 of 150 parts returned
  const schState = createSchSlimState();
  const makeSummaryWindow = (start) => ({
    ok: true,
    page: { uuid: 'pg-big', name: 'BigPage' },
    parts_total: 150,
    parts: Array.from({ length: 120 }, (_, i) => ({
      designator: `R${start + i}`,
      value: '10k',
      footprint: '0402',
      primitiveId: `p${start + i}`,
    })),
  });
  const s1 = slimSchematicSummaryResult(makeSummaryWindow(0), schState, {});
  assert.equal(s1.partial, true);
  const s2 = slimSchematicSummaryResult(makeSummaryWindow(1), schState, {});
  assert.equal(s2.partial, true);
  assert.equal(s2.parts_delta, undefined);
  assert.equal(s2.parts_removed, undefined);
});

test('P1-R3: Missing parts (SCH) or missing legend (PCB) never synthesizes fake removals or corrupts baseline', () => {
  // 1. SCH missing parts field
  const schState = createSchSlimState();
  const page = { uuid: 'pg-miss', name: 'P1' };
  const s1 = slimSchematicSummaryResult(
    { ok: true, page, parts: [{ designator: 'R1', value: '10k', primitiveId: 'e1' }] },
    schState,
    {},
  );
  assert.equal(s1.parts_delta, undefined);
  assert.equal(s1.parts_compact.length, 1);

  const s2 = slimSchematicSummaryResult({ ok: true, page }, schState, {});
  assert.equal(s2.parts_delta, undefined, 'missing parts field must NOT trigger parts_delta');
  assert.equal(s2.parts_removed, undefined);
  assert.equal(s2.parts_compact, undefined);

  // 3rd call with R1 still present -> baseline stayed intact, unchanged_count=1
  const s3 = slimSchematicSummaryResult(
    { ok: true, page, parts: [{ designator: 'R1', value: '10k', primitiveId: 'e1' }] },
    schState,
    {},
  );
  assert.equal(s3.parts_delta, true);
  assert.equal(s3.parts_unchanged_count, 1);
  assert.equal(s3.parts_removed, undefined);

  // 2. PCB voxel missing legend field
  const pcbState = createInteractiveSlimState();
  const baseVoxel = {
    ok: true,
    ticket: 'tkt-miss',
    grid_meta: { cell_mm: 0.5, cols: 10, rows: 10 },
    legend: [{ symbol: '@', ref: 'U1', layer: 1, col_range: [1, 2], row_range: [1, 2], center_cell: [1, 1] }],
    layers: [{ layer_id: 1, ascii: '@' }],
  };
  const v1 = slimVoxelResult(baseVoxel, pcbState, 'eda_pcb_voxel_map');
  assert.equal(v1.legend_delta, undefined);

  const missingLegendVoxel = {
    ok: true,
    ticket: 'tkt-miss',
    grid_meta: { cell_mm: 0.5, cols: 10, rows: 10 },
    layers: [{ layer_id: 1, ascii: '@' }],
  };
  const v2 = slimVoxelResult(missingLegendVoxel, pcbState, 'eda_pcb_voxel_plan');
  assert.equal(v2.legend_delta, undefined, 'missing legend field must NOT emit legend_removed');
  assert.equal(v2.legend_removed, undefined);
});

test('P1-R4: Lossless-before-trim guarantees visibility of 29th-char MPN diff, 7th pin diff, netflag/netport rotation, DRC warnings, and sub-mm PCB coords', () => {
  const cwd = tempWorkspace();
  try {
    // 1. 29th-character MPN diff in SCH summary is visible directly in parts_changed
    const schState = createSchSlimState();
    const page = { uuid: 'pg-mpn', name: 'MPN' };
    const mpnA = '1234567890123456789012345678A';
    const mpnB = '1234567890123456789012345678B';
    slimSchematicSummaryResult(
      { ok: true, page, parts: [{ designator: 'R1', value: mpnA, primitiveId: 'e1' }] },
      schState,
      { cwd, sessionId: 'r4' },
    );
    const mpn2 = slimSchematicSummaryResult(
      { ok: true, page, parts: [{ designator: 'R1', value: mpnB, primitiveId: 'e1' }] },
      schState,
      { cwd, sessionId: 'r4' },
    );
    assert.equal(mpn2.parts_delta, true);
    assert.equal(mpn2.parts_changed.length, 1);
    assert.ok(mpn2.parts_changed[0].includes(mpnB), `expected full MPN B in parts_changed, got ${mpn2.parts_changed[0]}`);

    // 2. include_coords=true preserves rotation on netflags and netports
    const rotSummary = slimSchematicSummaryResult(
      {
        ok: true,
        page: { uuid: 'pg-rot', name: 'Rot' },
        parts: [{ designator: 'U1', value: 'IC', x: 100, y: 200, rotation: 90, primitiveId: 'u1' }],
        netflags: [{ net: 'GND', count: 1, instances: [{ x: 10, y: 20, rotation: 180, primitiveId: 'nf1' }] }],
        netports: [{ name: 'CLK', directions: ['Netport-OUT'], count: 1, instances: [{ x: 30, y: 40, rotation: 180, primitiveId: 'np1' }] }],
      },
      createSchSlimState(),
      { includeCoords: true, cwd, sessionId: 'r4' },
    );
    assert.ok(rotSummary.netflags[0].includes('180°'));
    assert.ok(rotSummary.netports[0].includes('180°'));

    // 3. Netlist 7th pin change is directly visible in nets_changed AND backed by YAML
    const netState = createSchSlimState();
    const makeSevenPinNet = (pin7) => ({
      ok: true,
      schematic: 'DemoSch',
      mode: 'overview',
      total_nets: 1,
      named_nets: [
        { net: 'VBUS', pin_count: 7, pages: ['P1'], sample: ['U1.1', 'U1.2', 'U1.3', 'U1.4', 'U1.5', 'U1.6', pin7] },
      ],
    });
    const n1 = slimNetlistQueryResult(makeSevenPinNet('C7.1'), netState, { cwd, sessionId: 'r4' });
    assert.ok(n1._offloaded?.path.endsWith('.yaml'), 'overview >6-pin cap must trigger YAML offload');
    const n2 = slimNetlistQueryResult(makeSevenPinNet('C99.2'), netState, { cwd, sessionId: 'r4' });
    assert.equal(n2.nets_delta, true);
    assert.equal(n2.nets_changed.length, 1);
    assert.ok(n2.nets_changed[0].includes('C99.2'), `expected 7th pin C99.2 visible in nets_changed, got ${n2.nets_changed[0]}`);
    assert.ok(n2._offloaded?.path.endsWith('.yaml'));

    // 4. Standalone DRC with 13 warnings in a rule group: without cwd keeps all 13; with cwd offloads YAML before capping
    const drc13 = {
      ok: true,
      passed: true,
      error_count: 0,
      warning_count: 13,
      errors: [],
      warnings: [
        {
          rule: 'unconnected',
          count: 13,
          items: Array.from({ length: 13 }, (_, i) => ({
            page: 'P1',
            name: `W${i}`,
          })),
        },
      ],
    };
    const drcNoCwd = slimDrcCheckResult(drc13);
    assert.ok(drcNoCwd.warnings[0].includes('W12'), 'without cwd all 13 warnings must stay inline');
    assert.equal(drcNoCwd._offloaded, undefined);

    const drcWithCwd = slimDrcCheckResult(drc13, { cwd, sessionId: 'r4' });
    assert.ok(drcWithCwd._offloaded?.path.endsWith('.yaml'), 'capped standalone DRC warnings must be backed by YAML');
    assert.ok(drcWithCwd.warnings[0].includes('(+1)'), 'with YAML backup, 13th warning is compactly capped');

    // 5. PCB inspect small snapshot preserves 0.002mm precision (3 decimal places) & offloads if sub-um lossy
    const inspectTiny = slimInspectSelectionResult(
      {
        ok: true,
        anchor: {
          ref: 'U1',
          pins: [{ pin: '1', net: 'GND', xy_mm: [0.002, 0.0049] }],
        },
        moves: [],
      },
      { cwd, sessionId: 'r4' },
    );
    assert.equal(inspectTiny.anchor.pins_compact[0], '1:GND@[0.002,0.005]');
    assert.ok(inspectTiny._offloaded?.path.endsWith('.yaml'), 'sub-um rounding 0.0049->0.005 must persist full YAML');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

// The host runs every registered listener in order. The harness also listens
// for these events and must not replace the extension's baseline/offload hooks.
function mockExtensionEvents() {
  const listeners = new Map();
  return {
    on(event, fn) {
      const handlers = listeners.get(event) ?? [];
      handlers.push(fn);
      listeners.set(event, handlers);
    },
    async emit(event, input, ctx) {
      assert.ok(listeners.has(event), 'no listener registered for ' + event);
      let result;
      for (const handler of listeners.get(event)) {
        const change = await handler(input, ctx);
        if (change) {
          result = { ...result, ...change };
          input = { ...input, ...change };
        }
      }
      return result;
    },
  };
}

test('P1-R5: Async lifecycle epoch prevents in-flight request from old session polluting new session baseline', async () => {
  const registerExt = typeof extMod.default === 'function' ? extMod.default : extMod.default?.default;
  const hooks = mockExtensionEvents();
  const tools = new Map();
  const mockPi = {
    on: hooks.on,
    registerTool(def) { tools.set(def.name, def); },
    getActiveTools() { return []; },
    setActiveTools() {},
  };
  registerExt(mockPi);
  const summaryTool = tools.get('eda_schematic_summary');
  assert.ok(summaryTool);

  const origFetch = globalThis.fetch;
  const cwd = tempWorkspace();
  let resolveOldFetch;
  let fetchCount = 0;
  try {
    globalThis.fetch = () => {
      fetchCount++;
      const payload = {
        ok: true,
        page: { uuid: 'pg-race', name: 'P1' },
        parts: [{ designator: 'R1', value: '10k', primitiveId: 'r1' }],
      };
      if (fetchCount === 1) {
        return new Promise((resolve) => {
          resolveOldFetch = () =>
            resolve(new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } }));
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } }),
      );
    };

    // 1. Old session A starts async schematic_summary
    const oldPromise = summaryTool.execute('tc-old', {}, undefined, undefined, {
      cwd,
      sessionManager: { getSessionId: () => 'session-A' },
    });

    // 2. While in-flight, host switches to new session B
    await hooks.emit('session_before_switch');
    await hooks.emit('session_start');

    // 3. Old session A response finally arrives (must NOT write into session B's cache)
    resolveOldFetch();
    const oldRes = await oldPromise;
    assert.equal(JSON.parse(oldRes.content[0].text).parts_delta, undefined);

    // 4. Session B's first query on the exact same page MUST get full baseline, NOT parts_delta!
    const newRes = await summaryTool.execute('tc-new', {}, undefined, undefined, {
      cwd,
      sessionManager: { getSessionId: () => 'session-B' },
    });
    const newBody = JSON.parse(newRes.content[0].text);
    assert.equal(newBody.parts_delta, undefined, 'new session B must receive full baseline, not delta from old session A');
    assert.equal(newBody.parts_compact.length, 1);
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('P2-R1: YAML 1.2 round-trip preserves whitespace-only multiline strings, C1 controls, and >1024-char mapping keys', () => {
  const longKey = 'k'.repeat(1100);
  const payload = {
    ws_nl: '  \n',
    nl_ws_nl: '\n  \n',
    sp_two_nl: ' \n\n',
    tab_nl: '\t\n',
    c1_nel: 'before\x85after',
    c1_ctrl: 'a\x9fb',
    unicode_ls: 'line1\u2028line2\u2029line3',
    [longKey]: 'long-key-value',
  };
  const ser = serializeYamlWithSections(payload, { toolName: 'yaml_r2_edge', originalBytes: 2000 });
  const parsed = yamlPkg.parse(ser.yaml);
  assert.deepEqual(parsed, payload);
});

test('P2-R2: tool_result still offloads oversized structuredContent when text was compacted-only', async () => {
  const cwd = tempWorkspace();
  resetOffloadSequenceForTest();
  const registerExt = typeof extMod.default === 'function' ? extMod.default : extMod.default?.default;
  const hooks = mockExtensionEvents();
  registerExt({
    on: hooks.on,
    registerTool() {},
    getActiveTools() { return []; },
    setActiveTools() {},
  });
  try {
    // Pretty JSON > 16KB that compacts to < 16KB (compactedOnly) + distinct oversized structuredContent
    const prettyText = JSON.stringify({ ok: true, items: Array.from({ length: 240 }, (_, i) => ({ a: i })) }, null, 10);
    assert.ok(utf8Bytes(prettyText) > 16384);
    const scRes = await hooks.emit('tool_result',
      {
        type: 'tool_result',
        toolName: 'mcp__custom__dual',
        toolCallId: 'c-dual',
        input: {},
        content: [{ type: 'text', text: prettyText }],
        structuredContent: {
          records: Array.from({ length: 300 }, (_, i) => ({ id: i, detail: `structured_payload_${i}`, note: 'n'.repeat(40) })),
        },
        isError: false,
      },
      { cwd },
    );
    assert.ok(scRes?.content?.length === 2, 'must keep compacted text AND append structuredContent receipt');
    assert.equal(JSON.parse(scRes.content[0].text).items.length, 240);
    const scReceipt = JSON.parse(scRes.content[1].text);
    assert.equal(scReceipt.records_count, 300);
    assert.ok(scReceipt._offloaded.path.endsWith('.yaml'));
    const archivedYaml = fs.readFileSync(path.join(cwd, scReceipt._offloaded.path), 'utf8');
    const archivedParsed = yamlPkg.parse(archivedYaml);
    assert.equal(archivedParsed.records.length, 300);
    assert.equal(archivedParsed.records[299].detail, 'structured_payload_299');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('P2-R3: pruneHistoricalImagesBatch strictly caps single oversized 60-image message and honors custom small cap', () => {
  // 1. Single message with 60 images -> capped to default 12
  const singleHuge = [
    {
      role: 'toolResult',
      toolName: 'mcp__pdf_reader__dump',
      content: [
        { type: 'text', text: '{"ok":true,"pages":60}' },
        ...Array.from({ length: 60 }, (_, i) => ({ type: 'image', data: `pg-${i}`, mimeType: 'image/png' })),
      ],
    },
  ];
  const capped = pruneHistoricalImagesBatch(singleHuge, { keepRecent: 2, batchSize: 4 });
  assert.ok(capped);
  const imgsLeft = capped[0].content.filter((b) => b.type === 'image');
  assert.equal(imgsLeft.length, 12);
  // Keeps first 12 images (indices 0..11) and folds overflow #13..#60 explicitly
  assert.equal(imgsLeft[0].data, 'pg-0');
  assert.equal(imgsLeft[11].data, 'pg-11');
  assert.ok(capped[0].content.some((b) => b.type === 'text' && b.text.includes('#13')));
  assert.ok(capped[0].content.some((b) => b.type === 'text' && b.text.includes('#60')));

  // 2. Two messages: [1 image, 60 images] -> total remaining strictly <= 12
  const twoMsgs = [
    {
      role: 'toolResult',
      toolName: 'eda_render_schematic',
      content: [{ type: 'image', data: 'old-0', mimeType: 'image/png' }],
    },
    singleHuge[0],
  ];
  const cappedTwo = pruneHistoricalImagesBatch(twoMsgs, { keepRecent: 2, batchSize: 4 });
  assert.ok(cappedTwo);
  const totalTwo = cappedTwo.reduce((n, m) => n + m.content.filter((b) => b.type === 'image').length, 0);
  assert.equal(totalTwo, 12);

  // 3. Caller passing small custom maxTotalImages: 4 is honored directly
  const customCap = pruneHistoricalImagesBatch(singleHuge, { keepRecent: 2, batchSize: 4, maxTotalImages: 4 });
  assert.ok(customCap);
  assert.equal(customCap[0].content.filter((b) => b.type === 'image').length, 4);
});

test('P2-R6: EDA_OFFLOAD_THRESHOLD_BYTES uniformly governs resolveTrackAThresholdBytes', () => {
  const prev = process.env.EDA_OFFLOAD_THRESHOLD_BYTES;
  try {
    delete process.env.EDA_OFFLOAD_THRESHOLD_BYTES;
    assert.equal(resolveTrackAThresholdBytes(5120), 5120);

    process.env.EDA_OFFLOAD_THRESHOLD_BYTES = '32768';
    assert.equal(resolveTrackAThresholdBytes(5120), 32768);
    assert.equal(resolveTrackAThresholdBytes(4096), 32768);

    process.env.EDA_OFFLOAD_THRESHOLD_BYTES = 'not-a-number';
    assert.equal(resolveTrackAThresholdBytes(5120), 5120);
  } finally {
    if (prev === undefined) delete process.env.EDA_OFFLOAD_THRESHOLD_BYTES;
    else process.env.EDA_OFFLOAD_THRESHOLD_BYTES = prev;
  }
});
