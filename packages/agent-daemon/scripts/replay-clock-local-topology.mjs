// Isolated test harness. Freeze the schematic plan before this process reads any PCB.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {clockInput} from './whole-board-input.mjs';
import {classify,schematicInput} from './clock-topology-plan.mjs';
import {routeJoint,combine} from '../dist/pcb/block-first/jointEscape.js';
import {checkPackConnectivity} from '../dist/pcb/block-first/packConnectivity.js';
import {digest} from '../dist/pcb/block-first/routingMetrics.js';
import {validatePcbPatchOffline} from '../dist/pcb/pcbPatch.js';
import {buildRoute3DPatchFromScene} from '../dist/pcb/block-first/patchBuilders.js';
import {applyPatchToSceneInMemory as apply} from '../dist/pcb/localDifftest.js';

const [root,frozen,arm,seed='1']=process.argv.slice(2);
assert(root && frozen && ['topology','shuffle','all','interfaces'].includes(arm),
  'Expected snapshot, frozen plan, topology|shuffle|all|interfaces and optional seed');
const plan=JSON.parse(fs.readFileSync(frozen,'utf8').replace(/^\uFEFF/,''));
assert.deepEqual(plan, classify(schematicInput(root)), 'Incompatible frozen plan');
const cfg=clockInput(path.resolve(root)), {placed,world}=cfg.layout(false);
const T='T4-time-display', D='T3b-decoder2', ids=[D,T];
const expected=cfg.expected;
const alias=new Map(Object.entries(cfg.summary.aliases));
const targets=plan.filter(r=>r.stage!=='review'&&r.groups.some(g=>ids.includes(g.id))).map(r=>{
  const net=alias.get(r.net)??r.net;
  assert.deepEqual(r.groups.flatMap(g=>g.pins).sort(),expected.get(net),net);
  assert(cfg.nets.includes(net),net);
  return {...r,net};
});
const groups=nets=>nets.map(net=>({net,pins:expected.get(net)}));
const demand=nets=>nets.reduce((s,n)=>s+expected.get(n).length-1,0);
const locals=Object.fromEntries(ids.map(id=>[id,targets.filter(r=>r.stage!=='joint'&&r.groups[0].id===id)]));
const shared=targets.filter(r=>r.stage==='joint');
const selected=Object.fromEntries(ids.map(id=>{
  const list=locals[id],preferred=list.filter(r=>r.stage==='early');
  if(arm==='all')return [id,list.map(r=>r.net)];
  if(arm==='interfaces')return [id,[]];
  if(arm==='topology')return [id,preferred.map(r=>r.net)];
  // Random control matched within each block on both pin count and number of nets.
  const result=[];
  for (const size of new Set(preferred.map(r=>expected.get(r.net).length))){
    const same=r=>expected.get(r.net).length===size;
    const hash=r=>digest([seed,r.net]);
    const pool=list.filter(same).sort((a,b)=>hash(a).localeCompare(hash(b)));
    result.push(...pool.slice(0,preferred.filter(same).length).map(r=>r.net));
  }
  return [id,result];
}));
const population=targets.map(r=>r.net).sort();
assert.equal(new Set(population).size,population.length);
assert.deepEqual([locals[T].length,locals[D].length,shared.length],[145,93,50]);
const via={holeMm:.3,diameterMm:.5};
const constraints={...cfg.constraints,default_via_hole_mm:.3,default_via_diameter_mm:.5,
  net_rules:cfg.constraints.net_rules.map(r=>({...r,clearance_mm:Math.max(.16,r.clearance_mm??0)}))};
const rules={constraints};
const started=Date.now();
const limit={[D]:18000,[T]:23000,joint:24000};
const rows=[],promises=[],extras=[];
let scene=world;
const runner=(s,o)=>buildRoute3DPatchFromScene(s,{...o,track_width_mm:.15,clearance_mm:.16,
  net_widths_mm:Object.fromEntries(o.nets.map(n=>[n,.15])),
  net_clearances_mm:Object.fromEntries(o.nets.map(n=>[n,.16])),
  via_hole_mm:.3,via_diameter_mm:.5,allow_fine_pitch_neck_down:false},cfg.workspaceDir);
async function run(stage,id,nets,budget_ms){
  if(!nets.length)return;
  const start=Date.now();
  const {report:r,extras:copper}=await routeJoint({scene,placed,brief:cfg.brief,expected,
    nets:[...nets].sort(),budget_ms,layers:cfg.layers,via,contour:true,window:0,constraints},runner);
  const valid=copper.addTracks.length+copper.addVias.length?
    validatePcbPatchOffline(scene,copper,{minClearanceMm:.15}):{ok:true,errors:[]};
  const verified=r.verified.map(g=>g.net);
  const check=checkPackConnectivity({scene,patch:copper,placed,rules,required:groups([...promises,...verified])});
  const errors=[...valid.errors,...check.errors,...check.candidate.reopened];
  assert(!errors.length,JSON.stringify({stage,id,errors:errors.slice(0,4)}));
  assert(copper.addTracks.every(t=>cfg.layers.includes(t.layer)&&t.widthMm>=.15-1e-6));
  assert(copper.addVias.every(v=>v.diameterMm>=.499999&&v.holeMm>=.299999));
  promises.push(...verified);extras.push(copper);scene=apply(scene,copper);
  rows.push({stage,id,budget_ms,elapsed:Date.now()-start,requested:nets.length,demand:demand(nets),
    verified:verified.length,retained:demand(verified),unfinished:r.unfinished,unverified:r.unverified,
    rejected:r.rejected,segments:r.added_segments,vias:r.added_vias,
    attempts:r.attempts.map(a=>[a.block,a.allocated_ms,a.elapsed_ms,a.timeout,a.error?.slice(0,100)])});
}
const firstBudget=id=>Math.round(limit[id]*demand(selected[id])/demand(locals[id].map(r=>r.net)));
for(const id of ids) await run('early',id,selected[id],firstBudget(id));
await run('joint','joint',shared.map(r=>r.net),limit.joint);
for(const id of ids) await run('flex',id,locals[id].map(r=>r.net).filter(n=>!selected[id].includes(n)),limit[id]-firstBudget(id));
const patch=combine(extras);
const check=checkPackConnectivity({scene:world,patch,placed,rules,required:groups(population)});
const hard=checkPackConnectivity({scene:world,patch,placed,rules,required:groups(promises)});
const valid=validatePcbPatchOffline(world,patch,{minClearanceMm:.15});
assert.equal(rows.reduce((s,r)=>s+r.budget_ms,0),65000);
assert.equal(rows.reduce((s,r)=>s+r.requested,0),population.length);
assert.deepEqual(hard.errors,[]);
assert.deepEqual(hard.candidate.reopened,[]);
const failed=check.report.failed_nets;
assert.deepEqual(population.filter(n=>!promises.includes(n)),[...failed].sort());
function score(list){
  const ns=list.map(r=>r.net),done=ns.filter(n=>!failed.includes(n));
  return {nets:ns.length,total:demand(ns),closed:done.length,retained:demand(done)};
}
const scores={};
for(const id of ids){
  scores[id]={local:score(locals[id]),interface:score(shared.filter(r=>r.groups.some(g=>g.id===id))),
    predicted_early:score(locals[id].filter(r=>r.stage==='early')),
    predicted_flex:score(locals[id].filter(r=>r.stage==='flex'))};
}
const {shorts,sealed,protected_hits,after:board_open}=check.report;
console.log(JSON.stringify({arm,seed,plan:digest(plan),snapshot:cfg.summary.snapshot,budget_ms:65000,
  wall_ms:Date.now()-started,scope:score(targets),joint:score(shared),scores,
  board_open,shorts,sealed,protected_hits,patch:digest(patch),single_patch_errors:valid.errors,
  ops:valid.summary.totalOps,failed,rows},null,2));
