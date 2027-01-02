import { afterEach, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { buildPatchSemanticDiff, createBlockFirstService } from '../dist/pcb/block-first/service.js';
import { layoutOptions, measureCandidate, packRotations, routingStamp } from '../dist/pcb/block-first/routingMetrics.js';
import { rejectRoutingCandidate } from '../dist/pcb/block-first/routingController.js';
import { buildRegionReworkPatchFromScene } from '../dist/pcb/regionRework.js';
import { PcbToolLibraryStore } from '../dist/tools/toolLibraryStore.js';
import { buildOffloadedJsonSummary } from '../../agent-assets/extensions/eda-tools/offload.ts';

const nm = mm => Math.round(mm * 1e6);
function padPart(ref,x,y,net){
 const xNm = nm(x), yNm = nm(y);
 const bounds = { minXNm:nm(x-.5), maxXNm:nm(x+.5), minYNm:nm(y-.5), maxYNm:nm(y+.5) };
 const pin = { id:ref+'_1',number:'1',net,layer:1,xNm,yNm,bounds };
 return { id:ref,ref, name:ref, layer:1, xNm,yNm,bounds,frame:bounds,pins:[pin],holes:[],rotation:0,fixed:false,addIntoBom:true };
}
const scene = {
 target:{project:'offline',pcb:'test',tab:'test'},selected:[],board:{minXNm:0,minYNm:0,maxXNm:nm(50),maxYNm:nm(35)},
 boardOutlineKind:'rect',boardPolygon:[[0,0],[50,0],[50,35],[0,35]].map(([x,y])=>({xNm:nm(x),yNm:nm(y)})),
 boardHoles:[],boardAreaMm2:1750,copperLayers:[{id:1,name:'TopLayer',signal:true},{id:2,name:'BottomLayer',signal:true}],
 parts:[padPart('J1',10,12,'N1'),padPart('J2',25,12,'N1'),padPart('J3',10,20,'N2'),padPart('J4',25,20,'N2')],
 obstacles:[],tracks:[],vias:[],pours:[],silk:[]
};

const track = { id: 'a', layer: 1, net: 'N1', widthNm: nm(.15),
  a: { xNm: nm(10), yNm: nm(12) }, b: { xNm: nm(25), yNm: nm(12) } };
const wired = { ...scene, tracks: [track] };
const rip = { tool_id: 'route.ripup_nets', params: { nets: ['N1'] }, apply: true };
const workspaces = [];
const stores = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const ws of workspaces.splice(0)) fs.rmSync(ws, { recursive: true, force: true });
});

function setup(board = wired) {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcb-v38-'));
  workspaces.push(workspaceDir);
  let writes = 0;
  let complete = true;
  const patchService = {
    resolveLockedRefs: () => new Set(),
    captureLiveScene: async () => ({ scene: board }),
    runNativeOp: async ({ op }) => op.action === 'ratlines'
      ? { complete, unroutedCount: 170, byNet: { GND: 167, N1: 1, N2: 2 } }
      : { complete: true, passed: false, errorCount: 5046, byType: { 'Track Error': 4283, 'Via Size': 476 } },
    applyPatch: async ({ patch, sceneMatches }) => {
      expect(sceneMatches(board)).toBe(true);
      expect(sceneMatches({ ...board, target: { ...board.target, pcb: 'other' } })).toBe(false);
      writes++;
      board = measureCandidate(board, patch).after.scene;
      return { ok: true, checkpointId: 'cp' + writes };
    },
  };
  function restart() {
    const toolStore = new PcbToolLibraryStore(path.join(workspaceDir, 'tools.db'));
    stores.push(toolStore);
    return createBlockFirstService({ patchService, toolStore });
  }
  let service = restart();
  const run = (options, sceneOverride) =>
    service.runTool({ callerRole: 'pcb_floorplan', workspaceDir, sceneOverride, ...options });
  return {
    workspaceDir, run, writes: () => writes, restart: () => { service = restart(); },
    snapshot: (b) => run({ tool_id: 'analyze.routing_global' }, b),
    incomplete: () => { complete = false; },
    applyStaged: (staged_id) => service.applyStagedPatch({ workspaceDir, staged_id }),
  };
}

test('whole-board semantic delta includes untouched nets above 1500 segments', () => {
  const point = i => ({ xNm: nm(5 + .4 * (i % 100)), yNm: nm(23 + Math.floor(i / 100) * .5) });
  const parts = [...scene.parts, padPart('J5', 5, 23, 'N3'), padPart('J6', 5, 30.5, 'N3')];
  const patch = { addTracks: [{ layer: 1, net: 'N1', widthMm: .15, pointsMm: [[10, 12], [25, 12]] }] };
  for (const length of [1500, 1501]) {
    const tracks = Array.from({ length }, (_, i) => ({ ...track, id: 't' + i, net: 'N3', a: point(i), b: point(i + 1) }));
    expect(buildPatchSemanticDiff({ ...scene, parts, tracks }, patch).unrouted_non_gnd)
      .toEqual({ before: 2, after: 1, delta: -1 });
  }
});

test('skipping route cannot claim solved, even if the starting net was connected', async () => {
  const r = await buildRegionReworkPatchFromScene(wired, {
    refs: ['J1', 'J2'], moves: [{ ref: 'J1', x_mm: 11, y_mm: 12 }], skip_route: true,
  }, { lockedRefs: [] });
  expect(r.triageStatus).toBe('geometry_only');
  expect(r.beforeUnresolved).toBe(0);
  expect(r.afterUnresolved).toBe(1);
  expect(r.unresolved[0].net).toBe('N1');
});

test('preview never advances history and both live and reviewed commits reject a regression', async () => {
  const t = setup();
  const preview = await t.run({ ...rip, apply: false });
  expect(preview.routing_global).toMatchObject({
    outcome: 'preview', round: 0, estimate: { non_gnd: 1 },
    candidate: { before: 1, after: 2, reopened: ['N1'] },
  });
  expect(fs.existsSync(path.join(t.workspaceDir, '.eda-agent', 'routing-history'))).toBe(false);
  const rejected = await t.run({ ...rip, params: { ...rip.params, force_apply_partial: true } });
  expect(rejected.applied).toBe(false);
  expect(rejected.routing_global).toMatchObject({ round: 1, outcome: 'rejected', estimate: { non_gnd: 1 } });
  fs.writeFileSync(path.join(t.workspaceDir, '.eda-agent', 'pcb-brief.yaml'),
    ['schema_version: pcb-brief/v1', 'source: agent_contract', 'project_name: test', 'pcb_id: test',
      'modules:', '  - id: m', '    name: test', '    role: test', '    archetype: passive_array',
      '    refs: [J1, J2, J3, J4]', 'nets:', '  - name: N1', '    pins: [J1.1, J2.1]',
      '  - name: N2', '    pins: [J3.1, J4.1]'].join('\n'));
  const reviewed = await t.applyStaged(preview.staged_id);
  expect(reviewed.routing_global?.outcome).toBe('rejected');
  expect(t.writes()).toBe(0);
  expect(buildOffloadedJsonSummary('eda_pcb_tool_run', rejected, {}).routing_global).toEqual(rejected.routing_global);
});

test('no-patch attempts persist across restart, escalate at 3 and 6, and isolate boards and netlists', async () => {
  const t = setup();
  const noMatch = { ...rip, params: { nets: ['N2'] } };
  for (let round = 1; round <= 6; round++) {
    const r = await t.run(noMatch);
    expect(r.routing_global).toMatchObject({ round, outcome: 'no_patch', stalled_rounds: round });
    if (round === 2) t.restart();
    if (round === 3) expect(r.routing_global.strategy).toBe('compare_layouts');
  }
  const s = await t.snapshot();
  expect(s.routing_global).toMatchObject({ round: 6, strategy: 'repack_modules', best_observed: { non_gnd: 1 } });
  expect(s.analysis.recent).toHaveLength(6);
  expect((await t.snapshot({ ...wired, target: { ...wired.target, pcb: 'new' } })).routing_global.round).toBe(0);
  expect((await t.snapshot({ ...wired, parts: wired.parts.slice(1) })).routing_global.round).toBe(0);
  expect((await t.snapshot({ ...wired, target: { ...wired.target, tab: 'new' } })).routing_global.round).toBe(6);
});

test('two identical no-op routing attempts suppress a third solver invocation until the inputs change', async () => {
  const t = setup();
  const request = { tool_id: 'route.rust_3d', params: { nets: ['N1'] }, apply: true };
  for (let i = 1; i <= 2; i++) {
    const attempt = await t.run(request);
    expect(attempt.routing_global.round).toBe(i);
    expect(attempt.routing_global.outcome).toBe('no_patch');
  }
  const blocked = await t.run(request);
  expect(blocked.routing_global).toMatchObject({ round: 2, outcome: 'deferred', strategy: 'compare_layouts' });
  expect(t.writes()).toBe(0);
  const next = await t.run({ ...request, params: { ...request.params, layers: [1] } });
  expect(next.routing_global).toMatchObject({ outcome: 'no_patch', round: 3 });
});

test('official DRC stays separate, goes stale on commit and incomplete reads never show zero', async () => {
  const t = setup();
  const check = { tool_id: 'cli.drc_ratlines_read' };
  const result = await t.run(check);
  expect(result.routing_global).toMatchObject({
    strategy: 'fix_design_rules', estimate: { non_gnd: 1 },
    official: { non_gnd: 3, gnd: 167, total: 170, drc_errors: 5046, stale: false },
  });
  const applied = await t.run({ ...rip, params: { ...rip.params, allow_global_regression: true } });
  expect(t.writes()).toBe(1);
  expect(applied.routing_global).toMatchObject({
    estimate: { source: 'projected', non_gnd: 2 }, best_observed: { non_gnd: 1 }, official: { stale: true },
  });
  expect((await t.snapshot()).routing_global.official.stale).toBe(true);
  t.incomplete();
  const unverified = (await t.run(check)).routing_global;
  expect(unverified.official).toBeNull();
  expect(unverified.refresh_due).toBe(true);
  expect(unverified.best_official.non_gnd).toBe(3);
});

test('a projected gain needs a capture to set the observed record, and returning to the best is not a gain', async () => {
  const t = setup(scene);
  const wire = { tool_id: 'route.edit_explicit', apply: true, params: {
    tracks: [{ net: 'N1', layer: 1, width_mm: .15, points: [[10, 12], [25, 12]] }],
  } };
  const result = await t.run(wire);
  expect(result.routing_global).toMatchObject({
    outcome: 'applied', estimate: { non_gnd: 1 }, best_observed: { non_gnd: 2 }, stalled_rounds: 0,
  });
  expect((await t.snapshot()).routing_global.best_observed).toMatchObject({ non_gnd: 1, checkpoint_id: 'cp1' });
  const again = await t.run({ ...rip, params: { ...rip.params, allow_global_regression: true } });
  expect(again.routing_global).toMatchObject({ stalled_rounds: 1, estimate: { non_gnd: 2 } });
  const restored = await t.run(wire);
  expect(restored.routing_global).toMatchObject({
    stalled_rounds: 2, estimate: { non_gnd: 1 }, best_observed: { non_gnd: 1, checkpoint_id: 'cp1' },
  });
});

test('a change of copper revision invalidates official results even with identical geometry', async () => {
  const t = setup();
  await t.run({ tool_id: 'cli.drc_ratlines_read' });
  fs.writeFileSync(path.join(t.workspaceDir, '.eda-agent', 'pcb-review-contract.json'),
    JSON.stringify({ copper_revision: 1 }));
  expect((await t.snapshot()).routing_global.official.stale).toBe(true);
});

test('detects identical copper despite new IDs and reversed segments, but not moved copper', () => {
  const same = { ...wired, tracks: [{ ...track, id: 'other', a: track.b, b: track.a }] };
  expect(routingStamp(same)).toBe(routingStamp(wired));
  expect(routingStamp(same, true)).not.toBe(routingStamp(wired, true));
  expect(routingStamp({ ...wired, tracks: [{ ...track, widthNm: nm(.2) }] })).not.toBe(routingStamp(wired));
  const copy = measureCandidate(wired, {
    deleteTrackIds: ['a'], addTracks: [{ layer: 1, net: 'N1', widthMm: .15, pointsMm: [[25, 12], [10, 12]] }],
  });
  expect(rejectRoutingCandidate('route.rust_3d', copy)).toContain('相同');
});

test('layout compares external nets including tradeoffs and respects locks and fixed parts', () => {
  const board = { ...scene, parts: [
    padPart('U1', 5, 10, 'BUS0'), padPart('U2', 5, 12, 'BUS1'), padPart('U3', 15, 10, 'RF'),
    padPart('X1', 35, 10, 'BUS0'), padPart('X2', 35, 12, 'BUS1'), padPart('X3', 35, 10, 'RF'),
  ] };
  const blocks = [{ blockId: 'decoder', refs: ['U1', 'U2', 'U3'], pinnedWorldPosMm: { xMm: 10, yMm: 11 } }];
  const [choice] = layoutOptions(board, [], blocks).rotations;
  expect(choice).toMatchObject({ block: 'decoder', pinned: true, rotate_deg: 180, hpwl_saved_mm: 4 });
  expect(choice.longer[0].net).toBe('RF');
  expect(layoutOptions(board, ['u1'], blocks).rotations).toEqual([]);
  board.parts[1].fixed = true;
  expect(layoutOptions(board, [], blocks).rotations).toEqual([]);
});

test('packing ranks origin-based port rotations and exposes tradeoffs before placing copper', () => {
  const port = (net, worldXMm) => ({ net, worldXMm, worldYMm: 10 });
  const packed = [
    { blockId: 'decode', rotationDeg: 180, pinned: true, originXMm: 15, originYMm: 10,
      partsWorld: [{ ref: 'U10' }], ports: [port('A', 5), port('B', 6), port('RF', 20)] },
    { blockId: 'next', rotationDeg: 0, pinned: false, originXMm: 40, originYMm: 10,
      partsWorld: [{ ref: 'U22' }], ports: [port('A', 40), port('B', 40), port('RF', 40)] },
  ];
  expect(packRotations(packed, [])[0]).toMatchObject({
    block: 'decode', target_deg: 0, hpwl_saved_mm: 28, longer: [{ net: 'RF', extra_mm: 10 }],
  });
  expect(packRotations(packed, ['U10'])).toEqual([]);
});

test('move obstructing passives before proposing any outline change, preserve locked refs', () => {
  const parts = [padPart('U1', 12, 10, 'A'), padPart('U2', 12, 16, 'B'), padPart('C1', 12, 13, 'C')];
  for (const p of parts.slice(0, 2)) {
    p.pins = Array(8).fill(p.pins[0]);
    p.bounds = { minXNm: nm(7), maxXNm: nm(17), minYNm: p.yNm - nm(2), maxYNm: p.yNm + nm(2) };
  }
  expect(layoutOptions({ ...scene, parts }, [], []).move_aside).toEqual(['C1']);
  expect(layoutOptions({ ...scene, parts }, ['C1'], []).move_aside).toEqual([]);
  expect(layoutOptions({ ...scene, parts }, [], []).resize_proposal).toBeUndefined();
  const dense = { ...scene, parts, boardAreaMm2: 100 };
  expect(layoutOptions(dense, [], []).resize_proposal.requires_user_confirmation).toBe(true);
  expect(layoutOptions({ ...dense, boardOutlineKind: 'polygon' }, [], []).resize_proposal).toBeUndefined();
});
