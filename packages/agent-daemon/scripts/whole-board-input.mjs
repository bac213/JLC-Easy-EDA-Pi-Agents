// Board-specific exceptions belong in the fixture, never in a production netlist.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { physicalInputs, initialAssignments, planPhysical, ownership, compareTerminalNames } from '../dist/pcb/block-first/physicalPlan.js';
import { normalizeRefKey, validatePcbPatchOffline } from '../dist/pcb/pcbPatch.js';
import { applyPatchToSceneInMemory } from '../dist/pcb/localDifftest.js';
import { measureRouting, digest } from '../dist/pcb/block-first/routingMetrics.js';
import { resolveDefaultRoutingLayers } from '../dist/pcb/scene.js';
import { isGndNetName } from '../dist/pcb/localStageService.js';
import { isPowerRailNet } from '../dist/pcb/macroWorkOrder.js';
import { wave } from './replay-clock-channels.mjs';

const sorted=xs=>[...xs].sort();
const key=p=>normalizeRefKey(p.slice(0,p.lastIndexOf('.')))+p.slice(p.lastIndexOf('.'));
export const demand=groups=>groups.reduce((s,g)=>s+g.pins.length-1,0);
export function terminals(parts) {
  const nets=new Map(),seen=new Set();
  for (const p of parts) for (const k of p.pins) {
    const net=k.net?.trim();
    if (!net) continue;
    const pin=normalizeRefKey(p.ref)+'.'+k.number;
    assert(k.number && !seen.has(pin),'Ambiguous pad '+pin);
    seen.add(pin);
    if (!nets.has(net)) nets.set(net,[]);
    nets.get(net).push(pin);
  }
  return new Map([...nets].map(([n,pins])=>[n,sorted(pins)]));
}

export function reconcile(circuits,live,exceptions={}) {
  const sources=new Map(),used=new Map(),aliases=new Map();
  for (const c of circuits) for (const [net,pins] of Object.entries(c)) {
    assert(pins.length>0 && net.trim()===net);
    const all=sources.get(net)??new Set();
    for (const raw of pins) {
      const name=key(raw);
      assert(!used.has(name)||used.get(name)===net,'Conflicting terminal '+name);
      used.set(name,net);
      all.add(name);
    }
    sources.set(net,all);
  }
  const entries=[...sources].map(([net,pins])=>({net,pins:sorted(pins)}));
  const review=compareTerminalNames(entries,Object.fromEntries(live));
  assert.deepEqual(review.unmatched,[],'Inconsistent or ambiguous terminal groups');
  for (const {schematic,pcb} of review.aliases) aliases.set(schematic,pcb);
  const groups=new Map();
  for (const [name,set] of sources) {
    groups.set(aliases.get(name)??name,sorted(set));
  }
  for (const [n,pins] of Object.entries(exceptions)) {
    assert(!groups.has(n) && live.has(n) && pins.every(p=>!used.has(p)),'Stale exception '+n);
    assert.deepEqual(sorted(live.get(n)),sorted(pins));
    groups.set(n,sorted(pins));
  }
  assert.deepEqual(sorted(groups.keys()),sorted(live.keys()),'Unexpected PCB nets');
  return {groups,aliases};
}

export function emptyBoard(scene) {
  const old=new Set([...scene.tracks,...scene.vias,...scene.pours??[]].map(p=>p.id));
  const obstacles=scene.obstacles.filter(o=>!old.has(o.id)||!['Line','Via','Pour','Poured'].includes(o.type));
  assert(!obstacles.some(o=>['Line','Via','Pour','Poured'].includes(o.type)),'Unaccounted copper');
  return {...scene,tracks:[],vias:[],pours:[],obstacles};
}

export function prepare({scene,groups,classes,assignments,regroup=assignments,moves=[],constraints,brief,ws,meta={}}) {
  // Read the layer stack before removing pours so that reference planes stay reserved.
  const layers=resolveDefaultRoutingLayers(scene);
  const clear=emptyBoard(scene);
  const base=measureRouting(clear);
  const all=[...groups].filter(([,pins])=>pins.length>1).map(([net,pins])=>({net,pins}));
  const full=all.filter(g=>!isGndNetName(g.net));
  const scope=full.filter(g=>classes.get(g.net)==='signal');
  assert.equal(demand(full),base.metrics.non_gnd,'Empty board does not reproduce terminal demand');
  if (moves.length) {
    const v=validatePcbPatchOffline(clear,{moveParts:moves},{minClearanceMm:.15});
    assert(v.ok,JSON.stringify(v.errors));
  }
  const layout=changed=>{
    const table=changed?regroup:assignments;
    assert.deepEqual(sorted(ownership(table).keys()),sorted(clear.parts.map(p=>normalizeRefKey(p.ref))));
    const world=changed&&moves.length?applyPatchToSceneInMemory(clear,{moveParts:moves}):clear;
    const placed=table.map(({id,refs})=>({blockId:id,localTracksWorld:[],localViasWorld:[],localCopperSource:'preview_route',
      partsWorld:world.parts.filter(p=>refs.includes(normalizeRefKey(p.ref))).map(p=>({
        ref:p.ref,id:p.id,xMm:p.xNm/1e6,yMm:p.yNm/1e6,layer:p.layer,rotationDeg:p.rotation}))}));
    return {world,placed,moveParts:changed?moves:[]};
  };
  const summary={...meta,snapshot:digest([clear,brief,constraints,assignments,regroup,moves,layers,scope]),
    parts:clear.parts.length,pads:clear.parts.flatMap(p=>p.pins).length,holes:clear.parts.flatMap(p=>p.holes??[]).length,
    board_vertices:clear.boardPolygon?.length,static_obstacles:clear.obstacles.length,
    stack:scene.copperLayers.map(l=>l.id),layers,tracks_removed:scene.tracks.length,vias_removed:scene.vias.length,
    pours_removed:scene.pours?.length??0,non_ground:demand(full),
    demand:Object.fromEntries([...new Set(classes.values())].map(c=>[c,demand(all.filter(g=>classes.get(g.net)===c))])),
    signal_nets:scope.length,signal_demand:demand(scope)};
  return {summary,layers,full,scope,nets:scope.map(g=>g.net),clear,layout,expected:groups,workspaceDir:ws,brief,constraints};
}

export function clockInput(ws) {
  const scene=JSON.parse(fs.readFileSync(path.join(ws,'scene.json'),'utf8'));
  assert.equal(scene.parts.length,207);
  const input=physicalInputs(ws,undefined,scene.parts);
  assert.equal(input.circuits.length,5);
  const dir=path.join(ws,'.eda-agent','pcb-blocks');
  const blocks=fs.readdirSync(dir).filter(f=>f.endsWith('.json')).sort().map(f=>JSON.parse(fs.readFileSync(path.join(dir,f))));
  const assignments=initialAssignments(input.brief,blocks.map(b=>({id:b.blockId,refs:b.refs})));
  assert.equal(assignments.length,6);
  const {groups,aliases}=reconcile(input.circuits,terminals(scene.parts),{'$2N114':['LED2.1','R25.2']});
  const boardName=n=>aliases.get(n)??n;
  const brief={...input.brief,nets:input.brief.nets.map(n=>({...n,name:boardName(n.name)}))};
  const rails=new Set([...input.power.map(boardName),...brief.nets.filter(n=>n.signal_class==='power_rail').map(n=>n.name),
    boardName('VBAT_BK_MID1'),boardName('VBAT_BK_MID2')]);
  const classes=new Map([...groups.keys()].map(n=>[n,isGndNetName(n)?'ground':rails.has(n)||isPowerRailNet(n)?'power':'signal']));
  for (const name of input.circuits.flatMap(c=>Object.keys(c))) {
    if (/^XTAL/.test(name)) classes.set(boardName(name),'clock');
    if (/^RF1_/.test(name)&&!rails.has(boardName(name))) classes.set(boardName(name),'rf');
  }
  classes.set('$2N114','pcb_only');
  const plan=planPhysical({...input,brief,assignments,power:[...rails],circuits:[Object.fromEntries(groups)]});
  assert.deepEqual(plan.coverage.mismatches,[]);
  const choice=plan.candidates[0];
  assert.deepEqual(sorted(choice.transfer),sorted(wave.map(p=>p.ref)));
  const regroup=plan.describe(choice).assignments;
  const fixture=prepare({scene,groups,classes,assignments,regroup,moves:wave,brief,constraints:input.constraints,ws,
    meta:{board:'radio-clock',aliases:Object.fromEntries(aliases),pcb_only:['$2N114'],
      transfer:choice.transfer,cut_signals:[choice.signals_before,choice.signals_after],original_open:measureRouting(scene).metrics.non_gnd}});
  assert.equal(fixture.summary.non_ground,723);
  assert.equal(fixture.nets.filter(n=>n.startsWith('TM_')).length,19);
  assert.deepEqual(fixture.layers,[1,2,16]);
  return fixture;
}
