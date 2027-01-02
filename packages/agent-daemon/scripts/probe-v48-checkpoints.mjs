// Small service-level counterexamples derived from test/v48-power-return-and-geometry-controller.test.mjs (T7).
// These are observations, not assertions that a missing trace or a skipped critical rail is correct.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBlockFirstService } from '../dist/pcb/block-first/service.js';
import { synthesizePassiveArrayBlock } from '../dist/pcb/blockSynthesizer.js';

const nm = x => Math.round(x * 1e6);
const point = (x, y) => ({ xNm: nm(x), yNm: nm(y) });
const box = (x, y, u, v) => ({ minXNm: nm(x), minYNm: nm(y), maxXNm: nm(u), maxYNm: nm(v) });
function part(ref, x, rail) {
  const bounds = box(x - 1.5, 11.5, x + 1.5, 18.5);
  const pins = ['SIG1', rail, 'GND'].map((net, i) => {
    const y = 12.5 + i * 2.5;
    return { id: ref + '.' + (i + 1), number: String(i + 1), net, layer: i === 2 ? 12 : 1,
      ...point(x, y), bounds: box(x - .3, y - .3, x + .3, y + .3) };
  });
  return { id: ref, ref, name: ref, layer: 1, rotation: 0, fixed: false, addIntoBom: true,
    ...point(x, 15), bounds, frame: bounds, pins, holes: [] };
}

function summary(result) {
  const pr = result.diagnostics.power_return;
  const segments = net => (result.patch.addTracks ?? []).filter(t => t.net === net)
    .reduce((sum, t) => sum + t.pointsMm.length - 1, 0);
  return {
    ok: result.ok, errors: result.validation_errors, requested: pr?.power.rails_requested,
    verified: pr?.power.rails_verified, power_errors: pr?.hard_errors, custom_segments: segments('CUSTOM'),
    return_mode: pr?.gnd_return.mode, return_status: pr?.gnd_return.status,
    reported_ground_segments: pr?.gnd_return.added_segments, patch_ground_segments: segments('GND'),
    patch_ground_vias: (result.patch.addVias ?? []).filter(v => v.net === 'GND').length,
  };
}

async function probe(kind) {
  const custom = kind.startsWith('critical');
  const rail = custom ? 'CUSTOM' : 'VCC_5V';
  const copperLayers = [{ id: 1, name: 'TopLayer', signal: true }, { id: 2, name: 'BottomLayer', signal: true }];
  if (kind === '4L') copperLayers.splice(1, 0, { id: 15, name: 'GND', signal: false }, { id: 16, name: 'PWR', signal: true });
  const scene = {
    target: { project: 'proj-v48-pr', pcb: 'pcb-v48-pr', tab: 't1' },
    selected: [], silk: [], pours: [], vias: [], tracks: [], obstacles: [],
    board: box(0, 0, 48, 32), boardAreaMm2: 1536, boardHoles: [], boardOutlineKind: 'rect',
    copperLayers, parts: [part('U1', 8, rail), part('U2', 32, rail)],
  };
  const parent = path.resolve(os.tmpdir());
  const workspaceDir = fs.mkdtempSync(path.join(parent, 'v48-checkpoint-'));
  try {
    const dir = path.join(workspaceDir, '.eda-agent', 'pcb-blocks');
    fs.mkdirSync(dir, { recursive: true });
    for (const [blockId, ref] of [['BLK_L', 'U1'], ['BLK_R', 'U2']]) {
      const b = synthesizePassiveArrayBlock(scene, { blockId, refs: [ref] });
      fs.writeFileSync(path.join(dir, blockId + '.json'), JSON.stringify(b));
    }
    const service = createBlockFirstService({ patchService: {
      resolveLockedRefs: () => new Set(), applyPatch: () => assert.fail('Unexpected live write'),
    } });
    const base = { workspaceDir, sceneOverride: scene, apply: false, include_local_copper_visual: false };
    const joint_escape = {
      nets: ['SIG1'], include_power_return: true, layers: [1, 2], budget_ms: 12000,
      ...(kind !== 'critical-only' ? { power_nets: [rail] } : {}),
      ...(custom ? { critical_power_nets: [rail] } : {}),
    };
    const preview = await service.packBlocks({ ...base, options: { useMacroPrior: false, style: 'compact_flow' }, joint_escape });
    const id = preview.diagnostics.joint_escape?.checkpoint_id;
    const replay = id && await service.packBlocks({ ...base, joint_escape_id: id });
    return { kind, joint_escape, preview: summary(preview), replay: replay ? summary(replay) : null };
  } finally {
    if (path.dirname(workspaceDir) === parent && path.basename(workspaceDir).startsWith('v48-checkpoint-'))
      fs.rmSync(workspaceDir, { recursive: true, force: true });
  }
}

const probes = [];
for (const name of ['4L', '2L', 'critical-only', 'critical-explicit']) probes.push(await probe(name));
console.log(JSON.stringify(probes, null, 2));
