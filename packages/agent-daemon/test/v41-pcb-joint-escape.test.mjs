import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  connectionBudget, physicalPlan, verifyMembership, ports, virtualPad, box,
  replay, inherit, maskConflicts, removeNets, concatCopper,
} from '../scripts/pcb-joint-escape.mjs';

const modules=[{id:'a',refs:['U1','C1','U2'],anchor_refs:['U2']},{id:'b',refs:['U3']},{id:'c',refs:['U4']}];
const circuits=[{A:['U1.1','U3.1'],B:['U2.1','U2.2','U3.2','U4.2'],S:['U1.2','U2.3'],GND:['C1.1','U1.3']},
  {B:['U3.2','U4.2']}];
const args={modules,circuits,from:'a',to:'b',transfer:['U1','C1'],locked:[],rigid:[['U1','C1']],scope:['S','A']};

test('count each distinct pin and each extra block once, with no geometry',()=>{
  assert.deepEqual(connectionBudget(modules,circuits),{total:5,internal:2,remote:3,local:{a:2,b:0,c:0}});
  const moved=physicalPlan(args);
  assert.deepEqual(moved.refs,[['U2'],['C1','U1','U3']]);
  assert.deepEqual(moved.cross,['S']);
  assert.deepEqual(physicalPlan({...args,transfer:[]}).cross,['A']);
  assert.deepEqual(modules[0].refs,['U1','C1','U2']);
  assert.throws(()=>physicalPlan({...args,scope:['B']}),/Third block/);
});

test('reject incomplete groups, locks, anchors, duplicate or stolen refs',()=>{
  assert.throws(()=>physicalPlan({...args,transfer:['U1']}),/Split group/);
  assert.throws(()=>physicalPlan({...args,locked:['C1']}),/Locked/);
  assert.throws(()=>physicalPlan({...args,transfer:['U2']}),/anchored/);
  assert.throws(()=>physicalPlan({...args,transfer:['U1','U1']}),/Duplicate/);
  assert.throws(()=>physicalPlan({...args,transfer:['U4']}),/source/);
});

test('both regenerated blocks must match the same plan and exact refs',()=>{
  const plan=physicalPlan(args);
  const sides=plan.ids.map((id,i)=>({id,revision:plan.revision,parts:plan.refs[i].map(ref=>({ref}))}));
  verifyMembership(plan,sides);
  assert.throws(()=>verifyMembership(physicalPlan({...args,transfer:[]}),sides),/Stale/);
  sides[1].parts.pop();
  assert.throws(()=>verifyMembership(plan,sides),/membership/);
});

const via=ports(['A'],10,5)[0];
function part(ref,x,layer) {
  const bounds=box(x-.4,4.6,x+.4,5.4);
  const point={xNm:x*1e6,yNm:5e6,layer,bounds};
  return {id:ref,ref,...point,frame:bounds,rotation:0,holes:[],fixed:false,addIntoBom:true,
    pins:[{...point,id:ref+'.1',number:'1',net:'A'}]};
}
const scene={target:{project:'t',pcb:'t',tab:'t'},board:box(0,0,20,10),
  parts:[part('U1',3,1),part('U2',17,2)],obstacles:[],tracks:[],vias:[],silk:[],pours:[],selected:[],
  copperLayers:[1,2].map(id=>({id,name:String(id),signal:true}))};
const sides=scene.parts.map(p=>({id:p.ref,parts:[p]}));
function tracks(layer,x,y) {
  return {addTracks:[{layer,net:'A',widthMm:.15,pointsMm:[[x,5],[y,5]]}],addVias:[]};
}
const left=tracks(1,3,10), right=tracks(2,10,17), viaPatch={addVias:[via]};

test('synthetic boundary pads cannot count as real connectivity',()=>{
  assert.throws(()=>ports(['A','A'],10,5),/Invalid/);
  assert.throws(()=>ports(['A','B'],10,5,.6),/Invalid/);
  assert.throws(()=>replay({...scene,parts:[...scene.parts,virtualPad(via,0)]},left,['A']),/Synthetic/);
  const unjoined=replay(scene,concatCopper([left,right]),['A']);
  assert.equal(unjoined.remaining,1);
  assert.equal(unjoined.closed,0);
  const {report}=inherit(scene,sides,[concatCopper([left,viaPatch]),right],['A']);
  assert.equal(report.clean,true);
  assert.equal(report.closed,1);
  assert.equal(report.totalVias,1);
  assert.equal(report.droppedNets.length,0);
});

test('geometry and retained copper alone do not certify a shifted interface',()=>{
  const {report}=inherit(scene,sides,[concatCopper([left,viaPatch]),tracks(2,11,17)],['A']);
  assert.equal(report.droppedNets.length,0);
  assert.equal(report.remaining,1);
});

test('a conservative body mask rejects both copper and near vias; rollback removes the whole net',()=>{
  const bundle=concatCopper([left,right,viaPatch]);
  const masks=[{id:'near',type:'BoardVoid',bounds:box(9.91,5.38,10.09,5.6)},
    {id:'cross',type:'BoardVoid',bounds:box(4,4,5,6)}];
  assert.deepEqual(maskConflicts(masks,bundle),[['near','A'],['cross','A']]);
  assert.equal(replay({...scene,obstacles:masks},bundle,['A']).clean,false);
  assert.deepEqual(removeNets(bundle,new Set(['A'])),{addTracks:[],addVias:[]});
  assert.equal(bundle.addTracks.length,2);
});

test('archived results reconcile the placement, seam and actual retained connections',()=>{
  const data=JSON.parse(readFileSync(new URL('../../../docs/pcb-clock-escape-results.json',import.meta.url),'utf8'));
  const {budgets,denominators:d,batches}=data;
  for (const b of budgets) {
    assert.equal(b.internal+b.remote,d.schematicNonGround);
    assert.equal(Object.values(b.local).reduce((s,n)=>s+n,0),b.internal);
  }
  for (const block of data.archived.filter(b=>b.totalConns)) {
    assert.equal(block.totalConns,budgets[0].local[block.blockId]);
  }
  const joint=batches.open.find(r=>r.id==='new-joint');
  assert.equal(joint.local.reduce((s,r)=>s+r.total,0),d.dec+joint.sites);
  assert.equal(joint.inherited.remaining,0);
  assert.equal(joint.displacedLeft.clean,true);
  assert.deepEqual([...joint.displacedLeft.open].sort(),[...joint.cross].sort());
  for (const key of ['extend','repeat','repair','early']) {
    const {final,checkpoints}=batches[key][0].extension;
    assert(final.clean && !final.droppedNets.length);
    assert.equal(final.total,d.dec+d.tm);
    assert.equal(final.closed+final.remaining,final.total);
    assert.equal(final.closed+final.afterAll,d.projectedNonGround);
    assert.equal(final.stamp,checkpoints.at(-1).stamp);
    assert(checkpoints.every((p,i)=>!i || p.closed>=checkpoints[i-1].closed));
  }
  assert.deepEqual(batches.repeat[0].extension.final.open,batches.extend[0].extension.final.open);
});
