import test from 'node:test';
import assert from 'node:assert/strict';
import {register} from 'tsx/esm/api';
import {sample} from '../scripts/pcb-cases-v1.mjs';
const loader=register({namespace:'pcb-edit'});
test.after(()=>loader.unregister());
const use=n=>loader.import('../src/pcb/'+n+'.ts',import.meta.url);
const {createPcbLayout,drawing}=await use('layoutService');
const {checkedProposal}=await use('peripheralPolicy');
const {comparePeripherals}=await use('peripheralPlan');
async function setup(scene=sample([[3.7,1.7,2,1,-1],[3.7,-1.7,2,1,-1]])){
  let stamp='a'.repeat(64),reads=0;
  const writes=[];
  const run=createPcbLayout({async callCliCommand(path,p){
    if(path==='session.list')return [{sessionId:'one',status:'alive',headless:false}];
    if(!p.args?.plan){reads++;return {scene:structuredClone(scene),stamp};}
    const {plan,toggled}=p.args;
    assert.deepEqual(checkedProposal(scene,()=>plan.moves,toggled),plan);
    writes.push(plan);return plan.moves.length;
  }},fn=>fn());
  const first=await run({action:'preview',session:'one',compare:true,discover:true});
  const edit=(p,edit,stage=true)=>run({action:'adjust',ticket:p.ticket,edit,stage});
  const confirm=p=>run({action:'confirm',ticket:p.ticket,...p.translation?{choice:'best'}:{}});
  return {first,edit,run,confirm,scene,writes,reads:()=>reads,change:()=>stamp='b'.repeat(64)};
}
const move={kind:'move',ref:'C2',rightMm:.427,upMm:0};
const turn={kind:'rotate',ref:'C2',turn:180};
const swap={kind:'swap',ref:'C2',peer:'R1'};
const get=(p,ref='C2')=>p.review.moves.find(m=>m.ref===ref);
test('explicit move is not clipped at 8 mm or 16 mm and may be farther than its original staging pad',async()=>{
  const s=sample([[3.7,0,2,1,-1]]);
  const {pose}=await use('pose');
  s.parts[1]=pose(s.parts[1],{dxNm:-10e6,dyNm:0});
  const {first,edit}=await setup(s);
  const before=get(first,'R1');
  const far={kind:'move',ref:'R1',rightMm:-21,upMm:-6};
  const hint=await edit(first,far,false);
  const moved=get(hint,'R1');
  assert.ok(Math.abs(moved.x-before.x+21e6)<=25400);
  assert.ok(moved.mm>18);
  const staged=await edit(first,far);
  assert.deepEqual(staged.review,hint.review);
  const rotated=await edit(staged,{kind:'rotate',ref:'R1',turn:180});
  assert.deepEqual(get(rotated,'R1').bounds,moved.bounds);
  assert.deepEqual((await edit(rotated,{kind:'reset'})).review,first.review);
  assert.throws(()=>checkedProposal(s,()=>[{id:'R1',dxNm:-740*50800,dyNm:-120*50800}],[]),/距离/);
});
test('the closest legal snap wins even when every nearby slot exceeds automatic reach',async()=>{
  const {first,edit}=await setup();
  const next=await edit(first,{...move,rightMm:8.4});
  assert.ok(Math.abs(get(next).x-get(first).x-8.4e6)<=25400);
  const after=await edit(next,{kind:'rotate',ref:'R1',turn:180});
  assert.deepEqual(get(after),get(next));
  const exchanged=await edit(after,swap);
  assert.ok(Math.abs(get(exchanged,'R1').x-get(next).x)<=25400);
});
test('hover snaps to the grid. Staging rotates the ticket and replays at confirm only',async()=>{
  const {first,edit,confirm,scene,writes,reads}=await setup();
  const hint=await edit(first,move,false);
  assert.equal(hint.ticket,first.ticket);
  assert.equal(hint.trial,true);
  assert.equal(hint.editDepth,0);
  assert.equal(get(hint).x-get(first).x,8*50800);
  const p=await edit(first,move);
  assert.deepEqual(p.review,hint.review);
  assert.notEqual(p.ticket,first.ticket);
  assert.equal(p.expires,first.expires);
  assert.equal(p.editDepth,1);
  assert.deepEqual(get(p,'R1'),get(first,'R1'));
  await assert.rejects(confirm(first),/过期/);
  const q=await edit(p,turn);
  assert.equal(get(q).rotation,(get(p).rotation+180)%360);
  assert.equal(Math.hypot(get(q).x-get(p).x,get(q).y-get(p).y),1e6);
  assert.deepEqual(get(q).padNets,['S1','GND']);
  assert.equal(reads(),1);assert.equal(writes.length,0);
  await confirm(q);
  assert.deepEqual(drawing(scene,writes[0]).moves,q.review.moves);
  await assert.rejects(confirm(q),/过期/);
  assert.equal(reads(),2);assert.equal(writes.length,1);
});
test('swap exchanges slots while keeping identities. Undo and reset restore exact poses',async()=>{
  const {first,edit,confirm}=await setup();
  const p=await edit(first,swap);
  assert.ok(Math.abs(get(p).y-get(first,'R1').y)<=25400);
  assert.ok(Math.abs(get(p,'R1').y-get(first).y)<=25400);
  assert.equal(get(p).net,get(first).net);
  const q=await edit(p,move),u=await edit(q,{kind:'undo'});
  assert.deepEqual(u.review,p.review);
  const reset=await edit(u,{kind:'reset'});
  assert.equal(reset.editDepth,0);
  assert.deepEqual(reset.review,first.review);
  await confirm(reset);
});
test('failed edits retain the current preview, never take outside poses or write after a stale capture',async()=>{
  const {first,edit,confirm,writes,change}=await setup();
  const c=get(first);
  await assert.rejects(edit(first,{...move,rightMm:-c.x/1e6,upMm:-c.y/1e6}),/U1/);
  await assert.rejects(edit(first,{...move,rightMm:100}),/板框/);
  for(const cmd of [{...turn,ref:'U1'},{...move,ref:'X'},{...move,rightMm:30},{...move,dxNm:1},
    {...move,upMm:NaN},{...swap,peer:'C2'},{...turn,turn:45},{kind:'undo'}]){
    await assert.rejects(edit(first,cmd));
  }
  const p=await edit(first,turn);change();
  await assert.rejects(confirm(p),/失效/);
  assert.deepEqual(writes,[]);
});
test('manual rotation can snap away from a collision without moving unrelated neighbours',async()=>{
  const {first,edit,scene,writes,confirm}=await setup(sample([[0,3.7,2.8,1.2]]));
  const p=await edit(first,{kind:'rotate',ref:'R1',turn:90});
  assert.ok(get(p,'R1').bounds.minYNm>=4.3e6);
  await confirm(p);
  assert.notDeepEqual(writes[0].moves,comparePeripherals(scene,[]).best.moves);
});
test('swapping perpendicular slots may turn the parts to fit, while keeping each network',async()=>{
  const {first,edit,confirm}=await setup(sample([[3.7,0,5,1],[0,3.7,5,1]]));
  const p=await edit(first,swap);
  for(const ref of ['C2','R1']){
    const other=ref==='C2'?'R1':'C2',now=get(p,ref),prior=get(first,ref);
    assert.equal(now.net,prior.net);
    assert.equal(Math.abs(now.rotation-prior.rotation)%180,90);
    assert.ok(Math.hypot(now.x-get(first,other).x,now.y-get(first,other).y)<40_000);
  }
  await confirm(p);
});
test('a user can start from the pre-relief pose, undo back to it and replay it on confirm',async()=>{
  const s=sample([[3.7,0,2,1,-1,'AGND'],[3.7,.42]]);
  const [anchor,c]=s.parts;
  c.ref='C2';c.addIntoBom=true;
  anchor.pins[1].net='MCLK';s.parts.pop();s.selected=[anchor.id,c.id];
  const {first,run,edit,writes,confirm}=await setup(s);
  assert.equal(first.relief.ref,'C2');
  const stage=p=>run({action:'adjust',ticket:p.ticket,edit:turn,stage:true,prior:'before'});
  const p=await stage(first);
  assert.equal(p.relief,undefined);
  assert.deepEqual(p.review.access.affected.map(v=>v.net),['MCLK']);
  await assert.rejects(stage(p),/让位前/);
  const back=await edit(p,{kind:'undo'});
  assert.equal(back.restoredBefore,true);
  assert.deepEqual(back.relief.before,first.relief.before);
  const q=await stage(back);
  await confirm(q);
  assert.deepEqual(drawing(s,writes[0]).moves,q.review.moves);
});
