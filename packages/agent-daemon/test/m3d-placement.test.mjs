import test from 'node:test';
import assert from 'node:assert/strict';
import {tsImport} from 'tsx/esm/api';
import {casesV1,sample} from '../scripts/pcb-cases-v1.mjs';
const {planPeripherals, comparePeripherals} = await tsImport('../src/pcb/peripheralPlan.ts',import.meta.url);
const {checkedProposal}=await tsImport('../src/pcb/peripheralPolicy.ts',import.meta.url);
const {movePoint,moveBox,pose}=await tsImport('../src/pcb/pose.ts',import.meta.url);
const {measure,properCross,tree}=await tsImport('../src/pcb/placementQuality.ts',import.meta.url);
const {verifyReadback}=await tsImport('../src/pcb/pcbCanvasTx.ts',import.meta.url);
const {drawing}=await tsImport('../src/pcb/layoutService.ts',import.meta.url);

test('quarter turns are about the component origin, never the centre of the bounds',()=>{
  const origin={xNm:10,yNm:20}, m={dxNm:1,dyNm:-4,turn:90};
  assert.deepEqual(movePoint({xNm:12,yNm:23},origin,m),{xNm:8,yNm:18});
  assert.deepEqual(moveBox({minXNm:10,maxXNm:12,minYNm:20,maxYNm:23},origin,m),{minXNm:8,maxXNm:11,minYNm:16,maxYNm:18});
});
test('local MST and open-segment crossings exclude shared endpoints and collinear contact',()=>{
  const p=(xNm,yNm)=>({xNm,yNm}),a=p(0,0),b=p(3,4),c=p(3,0),d=p(0,4);
  assert.equal(tree([a,b,c,d]).reduce((s,e)=>s+e.length,0),10);
  assert.ok(properCross(a,b,c,d)); assert.ok(!properCross(a,b,b,c)); assert.ok(!properCross(a,b,a,b));
});
test('policy rejects arbitrary turns, unverified layers, off-centre and asymmetric footprints',()=>{
  const s=sample([[3.7,0]]),m=planPeripherals(s).moves[0];
  for(const turn of [45,360,-90,null,'90',NaN])assert.throws(()=>checkedProposal(s,()=>[{...m,turn}]));
  for(const edit of [c=>c.rotation=12,c=>c.xNm+=200000,c=>c.pins[1].bounds.minXNm-=1000]){
    const t=structuredClone(s);edit(t.parts[1]);assert.equal(comparePeripherals(t).best.moves[0].turn,undefined);
    assert.throws(()=>checkedProposal(t,()=>[{...m,turn:180}]));
  }
  for(const c of s.parts){c.layer=2;for(const p of c.pins)p.layer=2;}
  assert.throws(()=>checkedProposal(s,()=>[{...m,turn:180}]));
});
test('preview, pin centres, net identity and detached silk match rigid rotation; bad readback fails closed',()=>{
  const s=sample([[0,3.7,2.8,1.8]]),c=s.parts[1];c.rotation=270;
  s.silk.push({id:'i',type:'Attribute',owner:c.id,layer:3,locked:false,bounds:{...c.bounds,maxYNm:8000000}});
  const {best,base}=comparePeripherals(s),m=best.moves[0];
  assert.equal(m.turn,270);assert.ok(measure(s,best).totalNm<measure(s,base).totalNm);
  const after=structuredClone(s);after.parts[1]=pose(c,m);after.silk[0].bounds=moveBox(s.silk[0].bounds,c,m);
  const dto=drawing(s,best).moves[0];assert.equal(dto.to,180);assert.equal(dto.from,270);
  assert.equal(dto.y,after.parts[1].pins[0].yNm);assert.deepEqual(dto.pads,after.parts[1].pins.map(p=>p.bounds));
  verifyReadback(s,after,best);
  for(const edit of [t=>t.parts[1].pins.reverse(),t=>t.parts[1].rotation=270,t=>t.silk[0].bounds.minXNm+=100,t=>t.parts[1].pins[0].net='GND']){
    const bad=structuredClone(after);edit(bad);assert.throws(()=>verifyReadback(s,bad,best));
  }
});
test('v1 cases never lose a baseline part or worsen worst reach, obstruction or crossings; ink is neutral',()=>{
  const results={};
  // Fixed quality ceilings: comparing only to a freshly computed baseline
  // would silently pass a regression affecting both solver paths.
  const limits={reverse:[1,1340000],vertical:[1,1230000],mixed:[4,4750000],
    'detached-silk':[4,4750000],guard:[1,1210000],obstacle:[2,3920000],dense:[12,13030000],blocked:[0,0]};
  for(const [name,s] of casesV1()){
    const {base,best}=comparePeripherals(s);results[name]=best;
    assert.deepEqual(base,planPeripherals(s));assert.deepEqual(comparePeripherals(s).best,best);
    assert.deepEqual(checkedProposal(s,()=>best.moves),best);
    for(const m of base.moves)assert.ok(best.moves.some(b=>b.id===m.id));
    const a=measure(s,base),b=measure(s,best);
    assert.equal(b.count,limits[name][0]);assert.ok(b.totalNm<=limits[name][1],name);
    assert.ok(b.escapeBlocked<=a.escapeBlocked);assert.equal(b.crossings,0);
    assert.ok(b.maxNm<=a.maxNm&&b.totalNm<=a.totalNm&&b.blocked<=a.blocked&&b.crossings<=a.crossings,name);
  }
  assert.deepEqual(results.mixed,results['detached-silk']);assert.equal(results.guard.moves.length,1);
  assert.equal(results.reverse.moves[0].turn,180);assert.equal(results.blocked.moves.length,0);
});


test('no gratuitous quarter turn for a sub-micron difference; adjacent anchor escape lanes prefer narrower frontage',()=>{
  const s=sample([[0,3.7]]);
  assert.equal(comparePeripherals(s).best.moves[0].turn,undefined);
  const u=s.parts[0],p=u.pins[0];
  for(const i of [-2,-1,1,2])u.pins.push({...p,id:'extra'+i,net:'OTHER'+i,number:'x'+i,xNm:p.xNm+600000*i,
    bounds:{...p.bounds,minXNm:p.bounds.minXNm+600000*i,maxXNm:p.bounds.maxXNm+600000*i}});
  const q=measure(s,planPeripherals(s));assert.ok(q.escapeBlocked>0);
  s.silk.push({id:'logo',type:'Polyline',layer:3,locked:false,owner:'',bounds:s.board});
  assert.deepEqual(measure(s,planPeripherals(s)),q);
});
