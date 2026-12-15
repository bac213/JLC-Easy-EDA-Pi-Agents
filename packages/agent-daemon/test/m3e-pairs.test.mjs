import test from 'node:test';
import assert from 'node:assert/strict';
import {tsImport} from 'tsx/esm/api';
import {sample} from '../scripts/pcb-cases-v1.mjs';
const {comparePeripherals,preferChannels}=await tsImport('../src/pcb/peripheralPlan.ts',import.meta.url);
const {checkedProposal}=await tsImport('../src/pcb/peripheralPolicy.ts',import.meta.url);
const {pose}=await tsImport('../src/pcb/pose.ts',import.meta.url);
const {measure,properCross,intersects}=await tsImport('../src/pcb/placementQuality.ts',import.meta.url);
const {planPairs}=await tsImport('../src/pcb/pairedPlacement.ts',import.meta.url);
const {clear,GAP}=await tsImport('../src/pcb/scene.ts',import.meta.url);
const {drawing}=await tsImport('../src/pcb/layoutService.ts',import.meta.url);

function fixture(side=0) {
  const s=sample([[-.25,-3.5,2.8,1.2,1,'L'],[.25,-3.5,2.8,1.2,1,'H']]);
  s.parts[0].addIntoBom=true;
  s.parts[2].ref='R2';
  for(const [i,net] of ['A-','A+'].entries()){
    const r=s.parts[i+1];
    r.addIntoBom=true;r.name='22Ω';
    s.parts[0].pins[i].net=r.pins[0].net=net;
    const c=pose(r,{dxNm:side?side*7200000-r.xNm:20000000,dyNm:side?(-7-(side<0?i:1-i)*1.6)*1e6:0});
    c.id=c.ref='C'+(10+i);c.name='10uF';
    c.pins[0].net=r.pins[1].net;c.pins[1].net='IN'+i;
    s.parts.push(side>0?pose(c,{dxNm:0,dyNm:0,turn:180}):c);
  }
  const bridge=pose(s.parts[1],{dxNm:30000000,dyNm:0});
  bridge.ref=bridge.id='C3';bridge.name='2nF';bridge.pins[1].net='A+';
  s.parts.push(bridge);
  return s;
}
const snap=x=>Math.round(x*1e6/50800)*50800;
test('anchor solder space pushes both legs and the bridge reservation, not the pad origins',async()=>{
  const {inspectEdit}=await tsImport('../src/pcb/placementEdit.ts',import.meta.url);
  const s=fixture();s.selected=['U1'];
  const refs=['R1','R2'];
  const before=comparePeripherals(s,refs);
  const spaced={...s,assembly:[{ref:'U1',edges:[0,0,1,0]}]};
  const after=comparePeripherals(spaced,refs,before.best);
  assert.equal(after.channels.length,1);
  const [a]=before.channels,[b]=after.channels;
  assert.ok(b.bridge.bounds.maxYNm<=-5e6-GAP);
  assert.equal(a.bridge.bounds.maxYNm-b.bridge.bounds.maxYNm,20*50800);
  for(const [i,l] of b.lanes.entries()) {
    assert.deepEqual(l.points[0],a.lanes[i].points[0]);
    assert.equal(l.points.at(-1).yNm,a.lanes[i].points.at(-1).yNm-20*50800);
  }
  assert.deepEqual(after.channels,inspectEdit(spaced,after.best,[],[]).channels);
  assert.deepEqual(checkedProposal(spaced,()=>after.best.moves,refs),after.best);
  assert.deepEqual(comparePeripherals(s,refs,after.best).best,before.best);
});
test('a second seed must add a corridor without dropping a protected pair, a member or access quality',()=>{
  const channel=(...refs)=>({lanes:refs.map(ref=>({ref}))});
  const q={crossings:1,escapeBlocked:2,blocked:3};
  const first={channels:[channel('R1','R2')],score:q,best:{moves:[{id:'a'},{id:'b'}]}};
  const both={...first,channels:[...first.channels,channel('R3','R4')]};
  assert.ok(preferChannels(first,both));
  assert.ok(!preferChannels(first,first));
  for(const key of Object.keys(q))assert.ok(!preferChannels(first,{...both,score:{...q,[key]:q[key]+1}}));
  assert.ok(!preferChannels(first,{...both,best:{moves:[{id:'a'}]}}));
  assert.ok(!preferChannels(first,{...both,channels:[channel('R1','R3'),channel('R2','R4')]}));
});
test('manual adjustment drops stale lane and bridge guides if a leg turns away',async()=>{
  const {inspectEdit}=await tsImport('../src/pcb/placementEdit.ts',import.meta.url);
  const s=fixture();s.selected=['U1'];
  const r=comparePeripherals(s,['R1','R2']);
  const next=inspectEdit(s,r.best,[],[]);
  assert.deepEqual(next.channels,r.channels);
  assert.equal(next.channels.length,1);
  const changed=structuredClone(r.best);
  const m=changed.moves[0];
  m.turn=((m.turn??0)+180)%360||undefined;
  const result=inspectEdit(s,changed,[],[]);
  assert.deepEqual(result.channels,[]);
  assert.equal(result.unresolved.length,1);
});
test('paired ownership is available before placement and grants only the two direct resistors',()=>{
  for(const names of [['A-','A+'],['CLK_N','CLK_P']]){
    const s=fixture();
    s.selected=['U1'];
    for(const c of s.parts)for(const p of c.pins){
      if(p.net==='A-')p.net=names[0];
      if(p.net==='A+')p.net=names[1];
    }
    const {scope,best}=comparePeripherals(s,[]);
    assert.deepEqual(best.moves,[]);
    const [group]=scope.groups;
    assert.equal(group.kind,'pair');
    assert.deepEqual(group.refs,['R1','R2']);
    assert.deepEqual(group.next,['C10','C11']);
    assert.equal(group.bridge,'C3');
    assert.deepEqual(comparePeripherals(s,['R1']).scope.groups,scope.groups);
    const both=comparePeripherals(s,group.refs);
    assert.equal(both.channels.length,1);
    assert.deepEqual(both.best.moves.map(m=>m.ref).sort(),group.refs);
    assert.throws(()=>comparePeripherals(s,['C3']),/候选/);
    s.selected=['U1','R1'];
    assert.deepEqual(comparePeripherals(s,[]).scope.groups,[]);
  }
});
test('a pair shortcut requires two eligible legs and distinct populated non-rail branches',()=>{
  for(const edit of [s=>s.parts[0].addIntoBom=false,s=>s.parts[1].fixed=true,
    s=>s.parts[0].pins.push({...s.parts[0].pins[0],number:'3',net:'IN0'}),
    s=>s.parts[1].addIntoBom=false,s=>s.parts[3].addIntoBom=undefined,
    s=>s.parts[4].pins[1].net='AGND',s=>s.parts[4].pins[1].net='IN0',
    s=>s.parts[4].ref=s.parts[3].ref,s=>s.parts[5].addIntoBom=undefined,
    s=>s.parts[2].name='47Ω']){
    const s=fixture();s.selected=['U1'];edit(s);
    assert.deepEqual(comparePeripherals(s,[]).scope.groups,[]);
  }
});
test('a non-crossing centre line can still pass through the other resistor',async()=>{
  const s=fixture();
  const before=checkedProposal(s,()=>[
    {id:'R1',dxNm:snap(-33.95),dyNm:snap(-7.4),turn:90},
    {id:'C2',dxNm:snap(-37.55),dyNm:snap(-5)},
  ]);
  assert.equal(measure(s,before).crossings,0);
  assert.ok(measure(s,before).blocked);
  const {best,channels}=planPairs(s,before);
  assert.equal(channels.length,1);
  assert.equal(measure(s,best).blocked,0);
  assert.ok(measure(s,best).totalNm>measure(s,before).totalNm);
  assert.deepEqual(checkedProposal(s,()=>best.moves),best);
});
test('pad rounding by one nanometre relative to the insertion point does not erase a pair',()=>{
  for(const sign of [-1,1]) {
    const s=fixture();
    for(const pin of s.parts[2].pins) {
      pin.yNm+=sign;
      pin.bounds.minYNm+=sign;pin.bounds.maxYNm+=sign;
    }
    const {best,channels}=comparePeripherals(s,['R1','R2']);
    assert.equal(channels.length,1);
    assert.deepEqual(checkedProposal(s,()=>best.moves,['R1','R2']),best);
  }
});
test('paired exits fan out together, rotate their order through both bends and respect fixed next pads',()=>{
  for (const side of [0,-1,1]){
    const s=fixture(side),original=structuredClone(s);
    const {best,channels}=comparePeripherals(s,['R1','R2']);
    assert.equal(channels.length,1);
    const [group]=channels;
    assert.equal(group.bridge?.ref,'C3');
    assert.deepEqual(best.moves.map(m=>m.ref).sort(),['R1','R2']);
    const [a,b]=s.parts.slice(1,3).map(c=>pose(c,best.moves.find(m=>m.id===c.id)));
    assert.equal(a.rotation,b.rotation);
    if(side){
      assert.equal(Math.sign(a.yNm-b.yNm),-side);
      assert.equal(Math.sign(a.pins[1].xNm-a.pins[0].xNm),side);
    } else {
      assert.ok(a.xNm<b.xNm&&Math.abs(a.yNm-b.yNm)<=50800);
      assert.equal(a.rotation,90);
    }
    for(const lane of group.lanes){
      const other=lane.ref===a.ref?b:a;
      for(const [i,p] of lane.points.slice(1).entries()){
        const q=lane.points[i],dx=Math.abs(p.xNm-q.xNm),dy=Math.abs(p.yNm-q.yNm);
        assert.ok(!dx||!dy||dx===dy);
        assert.ok(!intersects(p,q,other.bounds));
      }
    }
    const [l,r]=group.lanes.map(l=>l.points);
    for(const [i,p] of l.slice(1).entries())for(const [j,q] of r.slice(1).entries())
      assert.ok(!properCross(l[i],p,r[j],q));
    assert.deepEqual(checkedProposal(s,()=>best.moves,['R1','R2']),best);
    assert.deepEqual(s,original);
  }
});
test('a neighbouring move can make space for the bridge but cannot disappear or change ownership',()=>{
  const s=fixture();
  const extra=sample([[0,0],[0,0],[1.3,-3.5,1.6,.8]]);
  const neighbour=extra.parts[3];
  s.parts[0].pins.push(extra.parts[0].pins[2]);
  s.parts.push(neighbour);s.selected.push(neighbour.id);
  const before=checkedProposal(s,()=>[
    {id:'R1',dxNm:snap(-32.8),dyNm:snap(-7.4),turn:90},
    {id:'C2',dxNm:snap(-35.2),dyNm:snap(-7.4),turn:90},
    {id:neighbour.id,dxNm:snap(-39.2),dyNm:snap(-5)},
  ]);
  const {best,channels}=planPairs(s,before);
  const slot=channels[0].bridge.bounds;
  assert.ok(!clear(pose(neighbour,before.moves[2]).bounds,slot,GAP));
  assert.ok(clear(pose(neighbour,best.moves[2]).bounds,slot,GAP));
  assert.deepEqual(best.moves.map(m=>[m.id,m.net,m.target]),before.moves.map(m=>[m.id,m.net,m.target]));
  assert.deepEqual(checkedProposal(s,()=>best.moves),best);
});
test('pairing requires two approved, populated series legs with matching topology',()=>{
  for (const edit of [s=>s.parts[2].name='1Ω',s=>s.parts[1].addIntoBom=false,
    s=>s.parts[0].addIntoBom=undefined,
    s=>s.parts[4].addIntoBom=undefined,s=>s.parts[3].pins[0].net='GND',
    s=>s.parts[2].pins[1].net='L']){
    const s=fixture();edit(s);
    assert.deepEqual(comparePeripherals(s).channels,[]);
  }
  const s=fixture();
  assert.deepEqual(comparePeripherals(s,['R1']).channels,[]);
  s.parts[5].addIntoBom=false;
  assert.equal(comparePeripherals(s).channels[0].bridge,undefined);
});
test('a crowded two-part branch can move together without claiming another off-board peer',()=>{
  const s=fixture();
  const extra=sample([[0,0],[0,0],[.75,-3.25,4,1.9],[.75,-3.25],[1.25,-3.25],[-.75,-3.25]]);
  const [, , ,cap,res,peer,left]=extra.parts;
  const edge=extra.parts[0].pins[4].bounds;
  edge.minYNm-=175000;edge.maxYNm+=175000;
  edge.minXNm+=35000;edge.maxXNm-=35000;
  cap.ref='C8';res.ref='R9';res.pins[0].net=peer.pins[0].net=cap.pins[0].net;
  s.parts[0].pins.push(extra.parts[0].pins[2],extra.parts[0].pins[4],extra.parts[0].pins[5]);
  s.parts.push(cap,res,peer,left);s.selected.push(cap.id,res.id,left.id);
  const before=checkedProposal(s,()=>[
    {id:'R1',dxNm:snap(-33.3),dyNm:snap(-7.65),turn:90},
    {id:'C2',dxNm:snap(-38.1),dyNm:snap(-5)},
    {id:cap.id,dxNm:snap(.75-40),dyNm:snap(-6.4),turn:90},
    {id:res.id,dxNm:snap(2.7-44),dyNm:snap(-5.75),turn:90},
    {id:left.id,dxNm:snap(-4.5-52),dyNm:snap(-5.75),turn:90},
  ]);
  const {best,channels}=planPairs(s,before);
  assert.equal(channels.length,1);
  assert.ok(!best.moves.some(m=>m.id===peer.id));
  for(const c of [cap,res]){
    const delta=plan=>plan.moves.find(m=>m.id===c.id).dxNm;
    assert.notEqual(delta(before),delta(best));
  }
  assert.deepEqual(checkedProposal(s,()=>best.moves),best);
});
function crowded() {
  const t=fixture();
  const ext=sample([[0,0],[0,0],[-.75,-3.5,3,1.65,-1],[.75,-3.5,3,1.65],[-1.25,-3.5,2.9,1.45],[1.25,-3.5,2.9,1.45,-1]]);
  const [, , ,left,right,rl,rr]=ext.parts;
  left.ref='C8';right.ref='C9';rr.ref='R6';
  rl.pins[0].net=left.pins[0].net;rr.pins[0].net=right.pins[0].net;
  t.parts.push(left,right,rl,rr);
  t.parts[0].pins.push(...ext.parts[0].pins.slice(2));
  for(const p of t.parts[0].pins){p.bounds.minYNm-=175000;p.bounds.maxYNm+=175000;p.bounds.minXNm+=35000;p.bounds.maxXNm-=35000}
  t.selected.push(left.id,right.id,rl.id,rr.id);
  const place=(c,x,y,turn)=>({id:c.id,dxNm:snap(x-c.xNm/1e6),dyNm:snap(y-c.yNm/1e6),turn});
  const input=checkedProposal(t,()=>[place(t.parts[1],-2.55,-8,90),place(t.parts[2],2.55,-8,90),
    place(left,0,-5.2),place(right,3.45,-5.2),place(rl,-4.35,-6,90),place(rr,0,-8,270)]);
  return {t,input,left,right,rl,rr};
}
test('adding one bulk capacitor keeps a proven pair and its neighbours when it fits independently',()=>{
  const {t,left}=crowded();
  const big=sample([[0,0,5.5,3.1,-1]]).parts[1];
  big.id=big.ref='C17';big.pins[0].net=left.pins[0].net;big.addIntoBom=true;
  t.parts.push(pose(big,{dxNm:40000000,dyNm:0}));t.selected.push(big.id);
  const selection=['R1','R2','C8','C9'], added=[...selection,'C17'];
  const prev=comparePeripherals(t,selection);
  assert.equal(prev.channels.length,1);
  const full=comparePeripherals(t,added);
  const next=comparePeripherals(t,added,prev.best);
  assert.deepEqual(next.best.moves.filter(m=>m.ref!=='C17'),prev.best.moves);
  assert.deepEqual(next.channels,prev.channels);
  assert.equal(next.score.count,prev.score.count+1);
  assert.ok(next.score.crossings<=full.score.crossings && next.score.blocked<=full.score.blocked);
  assert.deepEqual(checkedProposal(t,()=>next.best.moves,added),next.best);
  assert.deepEqual(comparePeripherals(t,added,prev.best).best,next.best);
  const removed=comparePeripherals(t,['R1','C17'],prev.best);
  assert.ok(!removed.best.moves.some(m=>m.ref==='R2'));
  assert.deepEqual(removed.channels,[]);
});
test('crowded neighbours stay on their own side of the pair without losing an open pad exit',()=>{
  const {t,input,left,right,rl,rr}=crowded();
  const before=new Set(),after=new Set();
  const prior=measure(t,input,before);
  const {best,channels}=planPairs(t,input);
  const next=measure(t,best,after);
  assert.equal(channels.length,1);
  assert.equal(before.has(left.id),false);assert.equal(after.has(left.id),false);
  assert.ok(next.crossings<=prior.crossings && next.escapeBlocked<=prior.escapeBlocked);
  for(const [p,side] of [[left,-1],[rl,-1],[right,1],[rr,1]]){
    const placed=pose(p,best.moves.find(m=>m.id===p.id));
    assert.equal(Math.sign(placed.xNm),side);
  }
  assert.deepEqual(checkedProposal(t,()=>best.moves),best);
});
test('a cold refit can turn the one stranded bulk capacitor without a previous ticket',()=>{
  const {t,input,left}=crowded();
  const big=sample([[0,0,7,3.1,-1]]).parts[1];
  big.id=big.ref='C17';big.pins[0].net=left.pins[0].net;big.addIntoBom=true;
  t.parts.push(pose(big,{dxNm:40000000,dyNm:0}));t.selected.push(big.id);
  const before=checkedProposal(t,()=>[...input.moves,{id:big.id,dxNm:snap(-72),dyNm:snap(-11.4)}]);
  const {best,channels}=planPairs(t,before);
  assert.equal(channels.length,1);
  assert.equal(best.moves.length,before.moves.length);
  assert.equal(best.moves.find(m=>m.ref==='C17').turn,180);
  assert.deepEqual(checkedProposal(t,()=>best.moves),best);
});
test('corridors belong to the review only, a blocked reservation is explicitly unresolved',()=>{
  const s=fixture();
  const result=comparePeripherals(s);
  const preview=drawing(s,result.best,result);
  assert.deepEqual(preview.channels,result.channels);
  assert.equal(drawing(s,result.base).channels,undefined);
  assert.doesNotMatch(JSON.stringify(preview.channels),/dxNm|uniqueId|net|\.\d+"/);
  const slot=result.channels[0].bridge;
  s.obstacles.push({id:'via',net:'OTHER',type:'Via',layer:1,bounds:slot.bounds});
  const blocked=comparePeripherals(s);
  assert.deepEqual(blocked.channels,[]);
  assert.deepEqual(drawing(s,blocked.best,blocked).unresolved,[['R1','R2']]);
  assert.deepEqual(checkedProposal(s,()=>blocked.best.moves),blocked.best);
});
