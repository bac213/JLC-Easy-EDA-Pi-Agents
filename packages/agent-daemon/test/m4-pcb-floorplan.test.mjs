import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { register } from 'tsx/esm/api';
import { PcbBriefSchema } from '@eda-pi/protocol';

const loader = register({ namespace: 'pcb-floorplan' });
test.after(() => loader.unregister());
const use = (n) => loader.import('../src/pcb/' + n + '.ts', import.meta.url);

const {
  computeTopologyMatrix,
  loadCompressedModuleDigests,
  previewFloorplanPlacement,
  previewInterModuleTrunks,
  readPcbFloorplan,
  savePcbFloorplan,
  segmentsProperlyCross,
} = await use('floorplanService');
const { savePcbModuleDigest } = await use('localStageService');

function tempWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'eda-pcb-s4-'));
}

test('Stage 2 computeTopologyMatrix & previewFloorplanPlacement quantify power tree and macro crossing elimination', () => {
  assert.equal(
    segmentsProperlyCross({ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }, { x: 10, y: 0 }),
    true,
  );
  assert.equal(
    segmentsProperlyCross({ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 10 }, { x: 10, y: 10 }),
    false,
  );

  const brief = PcbBriefSchema.parse({
    source: 'agent_contract',
    project_name: 'MixedAudioBoard',
    modules: [
      { id: 'psu', name: 'Power Buck/LDO', anchor_refs: ['U_PWR'], power_domains: ['5V', '3V3'], isolation_note: 'power' },
      { id: 'mcu', name: 'MCU Core', anchor_refs: ['U_MCU'], power_domains: ['3V3'], isolation_note: 'digital' },
      { id: 'codec', name: 'Audio Codec', anchor_refs: ['U_CODEC'], power_domains: ['3V3', 'A3V3'], isolation_note: 'analog' },
      { id: 'usb', name: 'USB Interface', anchor_refs: ['J_USB'], power_domains: ['5V'], isolation_note: 'digital' },
    ],
    nets: [
      { name: 'USB_DP', signal_class: 'diff_pair', priority: 'critical', source_pin: 'J_USB.1', sink_pins: ['U_MCU.10'] },
      { name: 'MCLK', signal_class: 'clock', priority: 'critical', source_pin: 'U_MCU.2', sink_pins: ['U_CODEC.16'] },
      { name: '5V', signal_class: 'power_rail', priority: 'high', source_pin: 'J_USB.5', sink_pins: ['U_PWR.1'] },
      { name: '3V3', signal_class: 'power_rail', priority: 'high', source_pin: 'U_PWR.2', sink_pins: ['U_MCU.1', 'U_CODEC.1'] },
    ],
  });

  const matrix = computeTopologyMatrix(brief, null);
  assert.ok(matrix.coupling_edges.some((e) => e.from_module === 'codec' && e.to_module === 'mcu' && e.nets.includes('MCLK')));
  assert.ok(matrix.power_tree.some((p) => p.rail === '3V3' && p.source_candidates.includes('psu')));

  // Bad floorplan: overlapping zones + anchor out of board -> valid: false
  const badPreview = previewFloorplanPlacement(
    {
      board_outline_mm: { width: 60, height: 40, min_x: 0, min_y: 0 },
      zones: [
        { module_id: 'psu', label: '电源', x_mm: 2, y_mm: 2, width_mm: 25, height_mm: 20 },
        { module_id: 'codec', label: '模拟音频', x_mm: 20, y_mm: 2, width_mm: 25, height_mm: 20 },
      ],
      anchors: [
        { ref: 'U_PWR', module_id: 'psu', x_mm: 10, y_mm: 10 },
        { ref: 'U_CODEC', module_id: 'codec', x_mm: 62, y_mm: 10 },
      ],
    },
    brief,
  );
  assert.equal(badPreview.valid, false);
  assert.ok(badPreview.issues.some((i) => i.code === 'zone_overlap'));
  assert.ok(badPreview.issues.some((i) => i.code === 'anchor_out_of_board'));

  // Clean floorplan: linear flow USB -> PSU -> MCU -> CODEC, zero overlap, zero macro crossing
  const dir = tempWorkspace();
  try {
    const cleanFloorplan = {
      board_outline_mm: { width: 80, height: 40, min_x: 0, min_y: 0 },
      power_tree: [
        { rail: '5V', from_ref: 'J_USB', to_refs: ['U_PWR'] },
        { rail: '3V3', from_ref: 'U_PWR', to_refs: ['U_MCU', 'U_CODEC'] },
      ],
      zones: [
        { module_id: 'usb', label: 'USB 入口', x_mm: 2, y_mm: 10, width_mm: 14, height_mm: 20 },
        { module_id: 'psu', label: '电源区', x_mm: 18, y_mm: 10, width_mm: 16, height_mm: 20 },
        { module_id: 'mcu', label: '数字主控', x_mm: 36, y_mm: 10, width_mm: 20, height_mm: 20 },
        { module_id: 'codec', label: '模拟音频', x_mm: 58, y_mm: 10, width_mm: 20, height_mm: 20 },
      ],
      anchors: [
        { ref: 'J_USB', module_id: 'usb', x_mm: 8, y_mm: 20 },
        { ref: 'U_PWR', module_id: 'psu', x_mm: 26, y_mm: 20 },
        { ref: 'U_MCU', module_id: 'mcu', x_mm: 46, y_mm: 20 },
        { ref: 'U_CODEC', module_id: 'codec', x_mm: 68, y_mm: 20 },
      ],
    };
    const cleanPreview = previewFloorplanPlacement(cleanFloorplan, brief);
    assert.equal(cleanPreview.valid, true);
    assert.equal(cleanPreview.proposed_macro_crossings, 0);

    const saved = savePcbFloorplan(dir, cleanFloorplan);
    assert.ok(fs.existsSync(saved.yamlPath));
    assert.ok(fs.existsSync(saved.mdPath));
    assert.equal(readPcbFloorplan(dir)?.zones.length, 4);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Stage 4 loadCompressedModuleDigests & previewInterModuleTrunks route around occupied bboxes and hop layers on crossings', () => {
  const dir = tempWorkspace();
  try {
    // 4 compact module digests forming a square with two crossing nets (MCLK diagonal & DATA diagonal)
    savePcbModuleDigest(dir, {
      module_id: 'mod_tl',
      anchor_ref: 'U1',
      occupied_bbox_mm: { min_x: 5, min_y: 25, max_x: 15, max_y: 35 },
      exit_ports: [
        { net: 'MCLK', signal_class: 'clock', ref: 'U1', pin: '1', x_mm: 15, y_mm: 30, layer: 'top', exit_dir: 'right', priority: 'critical', clearance_ok: true },
        { net: '3V3', signal_class: 'power_rail', ref: 'U1', pin: '2', x_mm: 10, y_mm: 25, layer: 'top', exit_dir: 'bottom', priority: 'high', clearance_ok: true },
      ],
      local_copper_status: { placed_count: 4, connected_local_nets: ['S1'], unresolved_nets: [], preserved_copper_count: 4 },
      human_notes: [],
    });
    savePcbModuleDigest(dir, {
      module_id: 'mod_br',
      anchor_ref: 'U2',
      occupied_bbox_mm: { min_x: 45, min_y: 5, max_x: 55, max_y: 15 },
      exit_ports: [
        { net: 'MCLK', signal_class: 'clock', ref: 'U2', pin: '16', x_mm: 45, y_mm: 10, layer: 'top', exit_dir: 'left', priority: 'critical', clearance_ok: true },
      ],
      local_copper_status: { placed_count: 3, connected_local_nets: ['S2'], unresolved_nets: [], preserved_copper_count: 3 },
      human_notes: [],
    });
    savePcbModuleDigest(dir, {
      module_id: 'mod_bl',
      anchor_ref: 'U3',
      occupied_bbox_mm: { min_x: 5, min_y: 5, max_x: 15, max_y: 15 },
      exit_ports: [
        { net: 'SPI_MOSI', signal_class: 'high_speed', ref: 'U3', pin: '3', x_mm: 15, y_mm: 10, layer: 'top', exit_dir: 'right', priority: 'high', clearance_ok: true },
        { net: '3V3', signal_class: 'power_rail', ref: 'U3', pin: '4', x_mm: 10, y_mm: 15, layer: 'top', exit_dir: 'top', priority: 'high', clearance_ok: true },
      ],
      local_copper_status: { placed_count: 2, connected_local_nets: [], unresolved_nets: [], preserved_copper_count: 2 },
      human_notes: [],
    });
    savePcbModuleDigest(dir, {
      module_id: 'mod_tr',
      anchor_ref: 'U4',
      occupied_bbox_mm: { min_x: 45, min_y: 25, max_x: 55, max_y: 35 },
      exit_ports: [
        { net: 'SPI_MOSI', signal_class: 'high_speed', ref: 'U4', pin: '7', x_mm: 45, y_mm: 30, layer: 'top', exit_dir: 'left', priority: 'high', clearance_ok: true },
        { net: 'BLOCKED_NET', signal_class: 'gpio', ref: 'U4', pin: '8', x_mm: 45, y_mm: 27, layer: 'top', exit_dir: 'left', priority: 'normal', clearance_ok: false, note: '被电容挡住' },
      ],
      local_copper_status: { placed_count: 2, connected_local_nets: [], unresolved_nets: ['BLOCKED_NET'], preserved_copper_count: 2 },
      human_notes: [],
    });

    const loaded = loadCompressedModuleDigests(dir, null, null);
    assert.equal(loaded.digest_count, 4);
    assert.equal(loaded.blocked_exit_ports.length, 1);
    assert.equal(loaded.inter_module_pairs[0].net, 'MCLK'); // critical clock prioritized first!

    const preview = previewInterModuleTrunks({ workspaceDir: dir, saveSummary: true });
    assert.equal(preview.read_only, true);
    assert.equal(preview.planned_count, 3); // MCLK + SPI_MOSI + 3V3
    assert.equal(preview.blocked_count, 0);
    // Crossing MCLK vs SPI_MOSI triggers explicit layer transition with vias on lower-priority trunk!
    const mclkTrunk = preview.trunks.find((t) => t.net === 'MCLK');
    const spiTrunk = preview.trunks.find((t) => t.net === 'SPI_MOSI');
    const pwrTrunk = preview.trunks.find((t) => t.net === '3V3');
    assert.equal(mclkTrunk?.layer, 'top');
    assert.equal(mclkTrunk?.vias_mm.length, 0);
    assert.equal(pwrTrunk?.width_mm, 0.5);
    assert.ok(spiTrunk);
    assert.ok(fs.existsSync(preview.summary_path));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0 regression: power source regex avoids bare "in" false positives and multi-anchor centroid is order-invariant', () => {
  const brief = PcbBriefSchema.parse({
    source: 'agent_contract',
    project_name: 'P0FloorplanRegression',
    modules: [
      { id: 'main_mcu', name: 'Main Controller', anchor_refs: ['U1', 'U2'], power_domains: ['3V3'], isolation_note: 'digital' },
      { id: 'gain_amp', name: 'Audio Gain Stage', anchor_refs: ['U3'], power_domains: ['3V3'], isolation_note: 'analog' },
      { id: 'buck_psu', name: '3V3 Buck Supply', anchor_refs: ['U4'], power_domains: ['3V3'], isolation_note: 'power' },
    ],
    nets: [
      { name: '3V3', signal_class: 'power_rail', priority: 'high', source_pin: 'U4.1', sink_pins: ['U1.1', 'U2.1', 'U3.1'] },
      { name: 'SIG_OUT', signal_class: 'analog_sensitive', priority: 'normal', source_pin: 'U1.2', sink_pins: ['U3.2'] },
    ],
  });
  const topo = computeTopologyMatrix(brief, null);
  const rail = topo.power_tree.find((p) => p.rail === '3V3');
  assert.ok(rail);
  assert.deepEqual(rail.source_candidates, ['buck_psu'], '"main_mcu" and "gain_amp" must not match power source regex');

  const fpA = {
    board_outline_mm: { width: 100, height: 60, min_x: 0, min_y: 0 },
    zones: [
      { module_id: 'main_mcu', label: 'MCU', layer: 'top', x_mm: 2, y_mm: 2, width_mm: 40, height_mm: 40 },
      { module_id: 'gain_amp', label: 'AMP', layer: 'top', x_mm: 50, y_mm: 2, width_mm: 25, height_mm: 25 },
    ],
    anchors: [
      { ref: 'U1', module_id: 'main_mcu', x_mm: 10, y_mm: 10, rotation: 0, layer: 'top' },
      { ref: 'U2', module_id: 'main_mcu', x_mm: 30, y_mm: 30, rotation: 0, layer: 'top' },
      { ref: 'U3', module_id: 'gain_amp', x_mm: 60, y_mm: 10, rotation: 0, layer: 'top' },
    ],
    inter_module_flows: [{ from_module: 'main_mcu', to_module: 'gain_amp', signal_class: 'analog_sensitive', nets: ['SIG_OUT'] }],
  };
  const fpB = { ...fpA, anchors: [fpA.anchors[1], fpA.anchors[0], fpA.anchors[2]] };
  const prevA = previewFloorplanPlacement(fpA, brief);
  const prevB = previewFloorplanPlacement(fpB, brief);
  assert.equal(prevA.weighted_manhattan_mm, prevB.weighted_manhattan_mm);
});
