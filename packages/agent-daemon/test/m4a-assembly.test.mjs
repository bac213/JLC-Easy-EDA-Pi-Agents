import test from 'node:test';
import assert from 'node:assert/strict';
import {register} from 'tsx/esm/api';
const loader=register({namespace:'assembly-tests'});
test.after(()=>loader.unregister());
const tsImport=(path,url)=>loader.import(path,url);
import {sample} from '../scripts/pcb-cases-v1.mjs';
const {createPcbLayout}=await tsImport('../src/pcb/layoutService.ts',import.meta.url);
const {checkedProposal}=await tsImport('../src/pcb/peripheralPolicy.ts',import.meta.url);
const {pose}=await tsImport('../src/pcb/pose.ts',import.meta.url);
const {verifyReadback}=await tsImport('../src/pcb/pcbCanvasTx.ts',import.meta.url);
const {placementPolicy}=await tsImport('../src/pcb/peripheralPolicy.ts',import.meta.url);
const {measure}=await tsImport('../src/pcb/placementQuality.ts',import.meta.url);
const {alignCapBanks}=await tsImport('../src/pcb/peripheralPlan.ts',import.meta.url);
test('reflow can widen a narrow landing without displacing the clock escape or changing rotations',async()=>{
  const {openReflowGaps}=await tsImport('../src/pcb/assemblyReflow.ts',import.meta.url);
  const {drawing}=await tsImport('../src/pcb/layoutService.ts',import.meta.url);
  const s=sample([[-1.1,3.7,2,1,-1],[1.25,3.7,2,1,1],[.1,3.7]],[[-4.33,5.85,3.6,1],[4.53,5.85,3.6,1]]);
  s.selected=s.parts.slice(0,3).map(c=>c.id);
  s.assembly=[{ref:'U1',edges:[1,0,0,0]}];
  s.parts[0].pins[2].net=s.parts[3].pins[0].net='MCLK';
  const {check}=placementPolicy(s);
  const place=n=>check(()=>s.parts.slice(1,3).map((c,i)=>({id:c.id,dxNm:(Math.round(((i?1.16:-1.16)*1e6-c.xNm)/50800)+n*i)*50800,dyNm:115*50800})));
  const before=place(0);
  const old=drawing(s,before);
  assert.ok(old.routes.find(r=>r.net==='S1').reason);
  assert.ok(!old.routes.find(r=>r.net==='MCLK').reason);
  const winner=openReflowGaps(s,before,check,[],[]);
  assert.deepEqual(winner.best,place(3));
  assert.ok(winner.routes.every(r=>!r.reason));
  assert.deepEqual(before,place(0));
});
test('a long outer row consumes spare inner slack before falling back; reach remains hard',async()=>{
  const {reflow}=await tsImport('../src/pcb/assemblyReflow.ts',import.meta.url);
  const s=sample([[3.7,0,2,1,-1],[3.7,0,2,1,-1]]);
  s.parts[0].pins.pop();s.parts[2].pins[0].net='S0';
  const before=checkedProposal(s,()=>s.parts.slice(1).map((c,i)=>({
    id:c.id,dxNm:Math.round(((i?11:6)*1e6-c.xNm)/50800)*50800,dyNm:0
  })));
  function after(mm){
    const scene={...s,assembly:[{ref:'U1',edges:[0,mm,0,0]}]};
    const {anchor,check}=placementPolicy(scene);
    return reflow(scene,before,anchor,check);
  }
  const next=after(1.5);
  assert.ok(next);
  const delta=next.moves.map((m,i)=>m.dxNm-before.moves[i].dxNm);
  assert.equal(delta[0],delta[1]);
  assert.ok(delta[0]>0 && delta[0]<1.5e6);
  assert.ok(measure(s,next).maxNm<=8e6);
  assert.equal(after(5),undefined);
});
test('parallel bank and adjacent pin prefer signal-in, with no global AGND pull',()=>{
  const s=sample([[3.7,0,2,1,1,'AGND'],[3.7,0,2,1,-1,'AGND'],[3.7,1,2,1,1,'AGND']]);
  const [u,c95,c94,c96]=s.parts;
  s.parts.forEach((c,i)=>{c.ref=['U1','C95','C94','C96'][i];c.addIntoBom=true});
  u.pins.splice(1,1);
  c94.pins[0].net=c95.pins[0].net;
  const {check}=placementPolicy(s);
  const moves=[c95,c94,c96].map((c,i)=>({id:c.id,dxNm:Math.round((6e6-c.xNm)/50800)*50800,dyNm:(i-1)*30*50800}));
  const plan=check(()=>moves);
  const aligned=alignCapBanks(s,plan,check,new Set());
  assert.deepEqual(aligned.moves.map(m=>m.turn),[180,undefined,180]);
  assert.ok(measure(s,aligned).bankCostNm<measure(s,plan).bankCostNm);
  const apart=check(()=>aligned.moves.map((m,i)=>i?m:{...m,dyNm:-60*50800}));
  assert.ok(measure(s,apart).bankCostNm>measure(s,aligned).bankCostNm);
  assert.equal(alignCapBanks(s,plan,check,new Set(['S0'])),plan);
  c94.pins[1].net='DGND';
  assert.equal(alignCapBanks(s,plan,check,new Set()),plan);
  assert.equal(measure(s,plan).bankCostNm,0);
});
function usb(){
  const s=sample([[-1,-3.7,2,1],[1,-3.7,2,1]]);
  s.parts.forEach((c,i)=>{c.ref=['USB1','R114','R113'][i];c.addIntoBom=true});
  s.selected=['U1'];
  return s;
}
async function start(scene=usb()) {
  const writes=[],seen=[];
  const run=createPcbLayout({async callCliCommand(path,p){
    if(path==='session.list')return [{sessionId:'one',status:'alive',headless:false}];
    if(!p.args?.plan)return {scene:structuredClone(scene),stamp:'a'.repeat(64)};
    writes.push(p.args);
    return p.args.plan.moves.length;
  }},fn=>fn(),undefined,undefined,async e=>{seen.push(e);return {summary:'test',candidates:[]}});
  const base=await run({action:'preview',session:'one',compare:true,discover:true});
  const apply=(p,ref,edges)=>run({action:'clearance',ticket:p.ticket,ref,edges});
  const adjust=(p,edit)=>run({action:'adjust',ticket:p.ticket,edit,stage:true});
  const confirm=p=>run({action:'confirm',ticket:p.ticket,...(p.translation?{choice:'best'}:{})});
  return {scene,run,base,writes,seen,apply,adjust,confirm};
}
test('reflow uses the old edge and rotation, pushes only the affected bank, preserves step rounding and replays',async()=>{
  const scene=sample([[-2,-3.7,2,1],[0,-3.7,2,1],[3.7,0,2,1],[0,3.7,2,1]]);
  scene.parts[0].rotation=90;
  const {base,apply,confirm,writes}=await start(scene);
  const first=await apply(base,'U1',[0,0,.51,0]);
  const next=await apply(first,'U1',[0,0,1,0]);
  for(const [i,m] of base.review.moves.entries()){
    const n=next.review.moves[i];
    assert.equal(n.rotation,m.rotation);
    assert.equal(n.x,m.x);
    assert.equal(n.y,m.y-(i<2?20*50800:0));
  }
  assert.deepEqual(next.review.assembly[0].edges,[0,0,1,0]);
  assert.equal(next.expires,base.expires);
  await confirm(next);
  assert.equal(writes.length,1);
});
test('infeasible clearance reports loss and allows one ticket-bound restore without a canvas read or write',async()=>{
  const {base,apply,run,writes,confirm}=await start();
  const first=await apply(base,'USB1',[0,0,1,0]);
  const blocked=await apply(first,'USB1',[10,10,10,10]);
  assert.equal(blocked.review.moves.length,0);
  assert.match(blocked.clearanceChange.warning,/少放 2 件/);
  assert.ok(!JSON.stringify(blocked.clearanceChange).includes(first.ticket));
  const restore={action:'restoreClearance',ticket:blocked.ticket};
  await assert.rejects(run({...restore,plan:base.review}),/额外/);
  const restored=await run(restore);
  assert.notEqual(restored.ticket,first.ticket);
  assert.equal(restored.expires,base.expires);
  assert.deepEqual(restored.review,first.review);
  assert.deepEqual(restored.translation,first.translation);
  assert.equal(restored.clearanceChange,undefined);
  assert.deepEqual(writes,[]);
  await assert.rejects(run(restore),/过期|失效/);
  await assert.rejects(confirm(first),/过期/);
  await confirm(restored);
  assert.equal(writes.length,1);
});
test('extra USB solder space affects initial solve, snapping, agent evidence and replay, not route origins',async()=>{
  const {scene,run,base,writes,seen,apply,adjust,confirm}=await start();
  assert.ok(base.review.moves.some(m=>m.bounds.maxYNm>-6e6));
  const next=await apply(base,'USB1',[0,0,2,0]);
  assert.notEqual(base.ticket,next.ticket);
  assert.equal(base.expires,next.expires);
  await assert.rejects(confirm(base),/过期/);
  assert.deepEqual(next.review.anchor,base.review.anchor);
  assert.equal(next.review.assembly[0].bounds.minYNm,-6e6);
  assert.equal(next.review.moves.length,2);
  assert.ok(next.review.moves.every(m=>m.bounds.maxYNm<=-6300000));
  assert.ok(next.review.routes.every(r=>!r.reason && r.points[0].yNm===-3700000));
  assert.ok(next.review.routes.some(r=>r.points.some(p=>p.yNm===-4150000)));
  await run({action:'agent',ticket:next.ticket,provider:'mock',modelId:'local'});
  assert.equal(seen[0].assembly[0].bounds[1],-6);
  const staged=await adjust(next,{kind:'move',ref:'R114',rightMm:-.5,upMm:.5});
  assert.ok(staged.review.moves.every(m=>m.bounds.maxYNm<=-6300000));
  await assert.rejects(apply(staged,'USB1',[0,0,0,0]),/微调/);
  await confirm(staged);
  assert.equal(writes.length,1);
  const {plan,toggled}=writes[0];
  const constrained={...scene,assembly:plan.assembly};
  assert.deepEqual(checkedProposal(constrained,()=>plan.moves,toggled),plan);
  const actual=structuredClone(scene);
  for(const m of plan.moves) {
    const i=actual.parts.findIndex(c=>c.id===m.id);
    actual.parts[i]=pose(actual.parts[i],m);
  }
  verifyReadback(scene,actual,plan);
  const invalid={...plan,assembly:[{ref:'USB1',edges:[0,0,4,0]}]};
  assert.throws(()=>verifyReadback(scene,actual,invalid),/装配/);
  assert.throws(()=>checkedProposal({...scene,assembly:invalid.assembly},()=>plan.moves,toggled),/装配/);
});
test('margins rotate with the part, survive ownership changes and can be reset; malformed requests cannot consume the ticket',async()=>{
  const {base,apply,adjust,run}=await start();
  for(const bad of [[1],[-1,0,0,0],[0,0,0,11],[0,'1',0,0],[null,0,0,0]])
    await assert.rejects(apply(base,'USB1',bad),/留空/);
  await assert.rejects(apply(base,'other',[0,1,0,0]),/位号/);
  const p=await apply(base,'R114',[.1,.2,.3,.4]);
  const q=await adjust(p,{kind:'rotate',ref:'R114',turn:90});
  const [a,b,c,d]=p.review.assembly[0].edges;
  assert.deepEqual(q.review.assembly[0].edges,[b,c,d,a]);
  const undo=await adjust(q,{kind:'undo'});
  const t=await run({action:'toggle',ticket:undo.ticket,ref:'R113'});
  assert.equal(t.review.assembly[0].ref,'R114');
  const clean=await apply(t,'R114',[0,0,0,0]);
  assert.equal(clean.review.assembly?.length??0,0);
});
