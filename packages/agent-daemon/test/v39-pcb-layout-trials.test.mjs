import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyTrial, matchTerminals, pinSpans, screenPlacement, selectTrial, translateGroup, trial, routeStages,
} from '../scripts/pcb-layout-trials.mjs';
import { boundaryPairs, inversePlacement, rowOrder } from '../scripts/pcb-inverse-placement.mjs';

const nm = mm => Math.round(mm * 1e6);
function part(ref, x, y, net) {
  const bounds = { minXNm: nm(x - .4), maxXNm: nm(x + .4), minYNm: nm(y - .4), maxYNm: nm(y + .4) };
  const pos = { xNm: nm(x), yNm: nm(y), layer: 1, bounds };
  return { id: ref, ref, ...pos, frame: bounds, rotation: 0, holes: [], fixed: false, addIntoBom: true,
    pins: net ? [{ ...pos, id: ref + '.1', number: '1', net }] : [] };
}
const scene = {
  target: { project: 'test', pcb: 'test', tab: 'test' }, selected: [], silk: [],
  board: { minXNm: 0, minYNm: 0, maxXNm: nm(40), maxYNm: nm(30) },
  tracks: [], vias: [], pours: [], obstacles: [],
  parts: [part('U1', 5, 5, 'BUS'), part('U2', 20, 5, 'BUS'),
    part('C1', 5, 10, 'CLK'), part('X1', 2, 10, 'CLK'), part('J9', 30, 18)],
};
const cfg = { nets: ['BUS'], layers: [1, 2], timeoutMs: 2000 };
const copper = { addTracks: [{ net: 'BUS', layer: 1, widthMm: 0.15, pointsMm: [[5, 5], [20, 5]] }] };
const fake = (patch = copper) => ({ unresolved: [], patch, durationMs: 1, netWidthsMm: {}, netClearancesMm: {} });

test('pin identities must match, even if terminal counts happen to be equal', () => {
  const ref = { BUS: ['U2.1', 'U1.1'], CLK: ['X1.1', 'C1.2'], LOST: ['J9.1'] };
  const match = matchTerminals(scene, ref, ['LOST', 'CLK', 'BUS', 'BUS']);
  assert.deepEqual(match.accepted, ['BUS']);
  assert.deepEqual(match.excluded.map(d => d.net), ['CLK', 'LOST']);
  assert.equal(match.excluded[0].found[0], 'C1.1');
  assert.equal(ref.BUS[0], 'U2.1');
});

test('a rigid move reducing bus span still fails a side constraint, fixed ref, or collision', () => {
  const moves = translateGroup(scene, ['U1', 'C1'], 4, 0);
  assert.deepEqual(moves.map(m => [m.xMm, m.yMm]), [[9, 5], [9, 10]]);
  assert.equal(pinSpans(scene).get('BUS'), 15);
  const screen = screenPlacement(scene, moves, { ...cfg, guards: ['CLK'] });
  assert.equal(screen.hpwlMm, 11);
  assert.equal(screen.eligible, false);
  assert.deepEqual(screen.errors, ['span:CLK']);
  assert.equal(screenPlacement(scene, moves, { ...cfg, frozen: ['C1'] }).eligible, false);
  assert.equal(screenPlacement(scene, moves, { ...cfg, locked: ['U1'] }).eligible, false);
  assert.equal(screenPlacement(scene, translateGroup(scene, ['U1'], 15, 0), cfg).eligible, false);
  assert.throws(() => translateGroup(scene, ['NO_REF'], 1, 1));
  assert.throws(() => screenPlacement(scene, moves, { ...cfg, guards: ['MISSING'] }));
});

test('the baseline cannot inherit candidate copper and missing footprints are masked', async () => {
  const initial = JSON.stringify(scene);
  const result = await trial(scene, [], cfg, async (branch, options) => {
    assert.equal(branch.obstacles[0].id, 'unknown:J9');
    assert.equal(branch.obstacles[0].layer, 12);
    assert.equal(options.protect_unrouted_escapes, true);
    assert.equal(options.allow_fine_pitch_neck_down, false);
    assert.equal(options.timeout_ms, 2000);
    return fake();
  });
  assert.equal(result.status, 'sample_pass');
  assert.equal(result.remaining, 0);
  assert.equal(result.afterAll, 1);
  assert.equal(result.beforeAll, 2);
  assert.equal(JSON.stringify(scene), initial);
  await assert.rejects(trial({ ...scene, tracks: [{}] }, [], cfg), /pre-routing/);
  await assert.rejects(trial(scene, [], { ...cfg, nets: ['ABSENT'] }), /initial connection/);
});

test('a positive solver receipt cannot override an open connection or truncated search', async () => {
  const mismatch = await trial(scene, [], cfg, async () => fake({}));
  assert.equal(mismatch.status, 'model_mismatch');
  assert.deepEqual(mismatch.disagreements, ['BUS']);
  const partial = await trial(scene, [], cfg, async () => ({ ...fake(), budgetStopped: true }));
  assert.equal(partial.status, 'inconclusive');
  const timeout = await trial(scene, [], cfg, async () => { throw new Error('timeout'); });
  assert.equal(timeout.status, 'inconclusive');
  const clean = { disagreements: [], diffOk: true, validationErrors: [], reopened: [], remaining: 0 };
  for (const change of [{ diffOk: false }, { reopened: ['CLK'] }, { validationErrors: ['short'] }]) {
    assert.equal(classifyTrial({ ...clean, ...change }), 'rejected');
  }
  assert.equal(classifyTrial({ ...clean, remaining: 1 }), 'partial');
});

const stageOptions = { nets: ['BUS', 'CLK'], layers: [1,2], timeout_ms: 3000, clearance_mm: .15 };
const traceCLK = { addTracks: [{ net: 'CLK', layer: 1, widthMm: 0.15, pointsMm: [[2,10],[5,10]] }] };
test('stages inherit copper, share one deadline, and replay both nets from the pristine scene', async () => {
  const r = await trial(scene, [], { ...cfg, nets: stageOptions.nets, timeoutMs: 3000, firstNets:['BUS'] },
    async (branch, options) => {
      if (options.nets[0] === 'BUS') {
        assert.equal(branch.tracks.length, 0);
        return fake();
      }
      assert.deepEqual(options.nets, ['CLK']);
      assert.equal(branch.tracks[0].net, 'BUS');
      assert.ok(options.timeout_ms <= 3000);
      return fake(traceCLK);
    });
  assert.equal(r.status, 'sample_pass');
  assert.equal(r.remaining, 0);
  assert.equal(r.copperMm, 18);
  assert.equal(r.stages.length, 2);
  assert.equal(scene.tracks.length, 0);
});

test('an unfinished, inconsistent, or destructive first stage never reaches the second stage', async () => {
  for (const [receipt, reason] of [
    [{ ...fake(), budgetStopped:true }, 'first_stage_unfinished'],
    [{ ...fake(), unresolved:[{net:'BUS'}] }, 'first_stage_unfinished'],
    [fake({}), 'first_stage_model_mismatch'],
  ]) {
    let calls = 0;
    const r = await routeStages(scene, stageOptions, ['BUS'], async () => { calls++; return receipt; });
    assert.equal(calls, 1);
    assert.equal(r.reason, reason);
  }
  await assert.rejects(routeStages(scene, stageOptions, ['XXX'], async () => fake()), /subset/);
  await assert.rejects(routeStages(scene, stageOptions, ['BUS'], async () =>
    fake({ ...copper, deleteTrackIds:['old'] })), /additive/);
  const short = await routeStages(scene, { ...stageOptions, timeout_ms: 1000 }, ['BUS'], async () => fake());
  assert.equal(short.reason,'insufficient_budget');
});

test('with identical fixed terminals, a top-layer wall removes the common landing region', () => {
  const config = { refs:['U1','C1'], nets:['BUS','CLK'], step:1, turns:[180] };
  const a = inversePlacement(scene,config);
  assert.ok(a.stats.reachable > 0);
  const [u,c] = a.choices[0].moves;
  assert.equal(c.yMm, u.yMm - 5);
  assert.equal(c.rotationDeg,180);
  const barrier = { layer:1, net:'OTHER', widthNm:nm(.2),
    a:{xNm:nm(10),yNm:0}, b:{xNm:nm(10),yNm:nm(30)} };
  const b = inversePlacement({ ...scene, tracks:[barrier] },config);
  assert.ok(b.stats.padClear > 0);
  assert.ok(b.nearest);
  assert.equal(b.stats.reachable,0);
  assert.deepEqual(b.choices,[]);
  const inner = inversePlacement({ ...scene, tracks:[{ ...barrier, layer:16 }] },config);
  assert.deepEqual(inner.choices,a.choices);
  assert.throws(() => inversePlacement(scene, { ...config, refs:['J9'] }), /movable/);
  assert.throws(() => inversePlacement(scene, { ...config, nets:['ABSENT'] }), /interface/);
});

test('a routed bus becomes a launch point before placing the moving pad', () => {
  const config = { refs:['U1'], nets:['BUS'], step:1, turns:[0] };
  const track = { layer:1, net:'BUS', widthNm:nm(.15),
    a:{xNm:nm(20),yNm:nm(5)}, b:{xNm:nm(15),yNm:nm(5)} };
  const parts = scene.parts.map(p => p.ref==='U2' ? {
    ...p, bounds:{minXNm:nm(18),maxXNm:nm(22),minYNm:nm(3),maxYNm:nm(7)},
  } : p);
  const same = inversePlacement({ ...scene, parts, tracks:[track] },config);
  const other = inversePlacement({ ...scene, parts, tracks:[{
    ...track,a:{xNm:nm(19),yNm:nm(5)},net:'OTHER',
  }] },config);
  assert.equal(same.stats.padClear,other.stats.padClear);
  assert.ok(same.stats.padClear < same.stats.bodyClear);
  assert.ok(same.choices[0].waveMm < same.choices[0].directMm);
  assert.ok(other.choices[0].waveMm > same.choices[0].waveMm);
});

test('no automatic winner for rejected routes, timeouts, or length/via tradeoffs', () => {
  const good = { id:'near',status:'sample_pass',diffOk:true,remaining:0,copperMm:42,vias:4 };
  const slow = { ...good, id:'slow',budgetStopped:true,copperMm:40 };
  const blocked = { ...good,id:'blocked',sealed:[['B','CLK','U1.1']],vias:2 };
  assert.deepEqual(selectTrial([slow,blocked]),{ frontier:[], preferred:null });
  const longer = { ...good,id:'wave',copperMm:44,vias:6 };
  assert.deepEqual(selectTrial([longer,slow,good]),{ frontier:['near'], preferred:'near' });
  assert.deepEqual(selectTrial([{ ...longer, vias:3 },good]),{ frontier:['wave','near'], preferred:null });
});

test('cross-block score counts each component once per signal and discounts fanout', () => {
  const inputs = [{ BUS:['A.1','A.2','B.1'],CLK:['A.3','C.2'],GND:['A.6','B.5'] },
    { BUS:['B.1','C.3'],PAIR:['A.5','B.2'] }];
  const b = new Map([['A',1],['B',2],['C',1]]);
  assert.deepEqual(boundaryPairs(inputs,b,new Set(['GND'])),[
    {a:'A',b:'B',weight:1.5,nets:['BUS','PAIR']},
    {a:'B',b:'C',weight:.5,nets:['BUS']},
  ]);
});

test('parallel pad rows have a reversible order, excluding multi-terminal nets', () => {
  const a = part('A',1,1,'N1'), b = part('B',3,3,'N1');
  a.pins.push(part('A',2,1,'N2').pins[0],part('A',4,1,'N3').pins[0]);
  b.pins.push(part('B',2,3,'N2').pins[0],part('B',1,3,'N3').pins[0]);
  const sample = { parts:[a,b,part('C',5,5,'N3')] };
  const inspect = () => rowOrder(sample,['N1','N2','N3'],'A','B');
  assert.deepEqual(inspect(),[{from:['N1','N2'],to:['N2','N1'],inversions:1}]);
  b.pins[0].xNm = nm(1);
  assert.equal(inspect()[0].inversions,0);
});
