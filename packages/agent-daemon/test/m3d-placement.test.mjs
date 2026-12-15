import test from 'node:test';
import assert from 'node:assert/strict';
import {tsImport} from 'tsx/esm/api';
import {casesV1,sample} from '../scripts/pcb-cases-v1.mjs';
const {planPeripherals, comparePeripherals, uncrossPeripherals,preferExpanded} = await tsImport('../src/pcb/peripheralPlan.ts',import.meta.url);
const {checkedProposal}=await tsImport('../src/pcb/peripheralPolicy.ts',import.meta.url);
const {movePoint,moveBox,pose}=await tsImport('../src/pcb/pose.ts',import.meta.url);
const {measure,properCross,tree}=await tsImport('../src/pcb/placementQuality.ts',import.meta.url);
const {verifyReadback}=await tsImport('../src/pcb/pcbCanvasTx.ts',import.meta.url);
const {drawing}=await tsImport('../src/pcb/layoutService.ts',import.meta.url);

test('crowded selections use the 245-pose budget, retain old guides and solve more on replay',()=>{
  const s=sample(Array.from({length:20},(_,i)=>[(i%10-4.5)*.7,i<10?3.7:-3.7,2.1,1.2,i%2?1:-1]));
  const result=comparePeripherals(s);
  assert.equal(result.trials,245);
  assert.equal(result.improved,true);
  assert.equal(result.score.count,20);
  assert.ok(result.score.totalNm<47e6 && result.score.maxNm<3.4e6);
  // The 49-pose winner had seven local guides with the no-underpass policy.
  const solved=drawing(s,result.best,result).routes.filter(r=>!r.reason).map(r=>r.ref);
  for(const ref of ['C16','C8','C6','C4','C14','C10','C20'])assert.ok(solved.includes(ref),ref);
  assert.ok(solved.length>=10);
  assert.ok(result.score.blocked<=12 && result.score.escapeBlocked<=14 && result.score.crossings<=2);
  assert.deepEqual(checkedProposal(s,()=>result.best.moves),result.best);
  assert.deepEqual(comparePeripherals(s),result);
  assert.ok(comparePeripherals(sample([[0,3.7]])).trials<=4);
});
test('at the 24-part limit, extra combinations keep every previously solvable terminal',()=>{
  const s=sample(Array.from({length:24},(_,i)=>[(i%12-5.5)*.7,i<12?3.7:-3.7,2.1,1.2,i%2?1:-1]));
  const r=comparePeripherals(s);
  assert.equal(r.trials,245);
  assert.equal(r.score.count,24);
  assert.ok(r.score.blocked<=8 && r.score.crossings<=2 && r.score.escapeBlocked<=10);
  const solved=drawing(s,r.best,r).routes.filter(p=>!p.reason);
  for(const i of [24,12,1,13,16,4,3,18,15,6,20,8,22,10,14,2,23,11,5,17])
    assert.ok(solved.some(p=>p.net==='S'+(i-1) && p.pin==='1' && p.kind==='local'),'lost S'+(i-1));
  assert.deepEqual(checkedProposal(s,()=>r.best.moves),r.best);
});
test('a locked part alone does not trigger another search on a clear layout',()=>{
  const [,s]=casesV1().find(([name])=>name==='dense');
  s.parts[1].fixed=true;
  const result=comparePeripherals(s);
  assert.equal(result.score.count,11);
  assert.deepEqual(result.best.skipped.map(m=>m.ref),[s.parts[1].ref]);
  assert.equal(result.trials,17);
  assert.equal(result.improved,false);
});
test('extra budget cannot buy a shorter layout by losing a channel, priority, member or supply exit',()=>{
  const a={best:{moves:[{id:'a'}]},channels:[{lanes:[{ref:'R1'},{ref:'R2'}]}],unresolved:[],
    priorities:[{ref:'C1',met:true}],feeds:[{ref:'R3',pin:'1',side:'left'}],
    score:{count:1,crossings:3,blocked:1,escapeBlocked:2,maxNm:3e6,totalNm:6e6}};
  const b={...a,score:{...a.score,crossings:2,totalNm:5e6}};
  assert.ok(preferExpanded(a,b));
  assert.ok(!preferExpanded(a,a));
  const detour={...a,score:{...a.score,totalNm:7e6,maxNm:3.4e6}};
  assert.ok(!preferExpanded(a,detour));
  assert.ok(preferExpanded(a,detour,true));
  assert.ok(!preferExpanded(a,{...detour,score:{...detour.score,maxNm:3.6e6,crossings:1}},true));
  assert.ok(!preferExpanded(a,{...detour,channels:[]},true));
  const preferred={...a,feeds:[{...a.feeds[0],preferred:'left'}]};
  assert.ok(!preferExpanded(preferred,{...b,feeds:[{...preferred.feeds[0],side:'right'}]}));
  for(const change of [{best:{moves:[]}},{channels:[]},{priorities:[{ref:'C1',met:false}]},
    {feeds:[{ref:'R3',pin:'1'}]},{score:{...b.score,blocked:2}},{score:{...b.score,escapeBlocked:3}},
    {score:{...b.score,totalNm:12e6}}])
    assert.ok(!preferExpanded(a,{...b,...change}));
});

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
test('crossed same-edge exits can exchange slots and facing without changing pads or nets',()=>{
  const s=sample([[.25,-3.5],[-.25,-3.5]]);
  s.parts[2]=pose(s.parts[2],{dxNm:0,dyNm:12000});
  const [,a,b]=s.parts;
  b.ref='R2';
  const grid=n=>Math.round(n*1e6/50800)*50800;
  const before=checkedProposal(s,()=>[
    {id:a.id,dxNm:grid(-35),dyNm:grid(-7.6)},
    {id:b.id,dxNm:grid(-33),dyNm:grid(-7.5),turn:180},
  ]);
  assert.equal(measure(s,before).crossings,1);
  const original=structuredClone(before);
  const after=uncrossPeripherals(s,before);
  assert.equal(measure(s,after).crossings,0);
  assert.ok(measure(s,after).totalNm<measure(s,before).totalNm);
  assert.deepEqual(after.moves.map(({id,pin,net,target})=>[id,pin,net,target]),
    before.moves.map(({id,pin,net,target})=>[id,pin,net,target]));
  assert.deepEqual(after.moves.map(m=>m.turn),[180,undefined]);
  assert.deepEqual(checkedProposal(s,()=>after.moves),after);
  assert.deepEqual(before,original);
  assert.deepEqual(uncrossPeripherals(s,after),after);
  // The two original origins have different grid offsets. A nearby obstacle
  // can rule out a swapped position even though the previous one was safe.
  const right=pose(a,after.moves[0]).bounds;
  const previous=pose(b,before.moves[1]).bounds;
  const x=right.minXNm+100000;
  const y=right.minYNm<previous.minYNm ? previous.minYNm-300000-5 : previous.maxYNm+300000;
  s.obstacles.push({id:'o',net:'',type:'Region',layer:1,bounds:{minXNm:x,maxXNm:x+10,minYNm:y,maxYNm:y+5}});
  assert.deepEqual(checkedProposal(s,()=>before.moves),before);
  assert.deepEqual(uncrossPeripherals(s,before),before);
});
test('a neighbour may cross the other leg after exchange if no direct link gains crossings',()=>{
  const s=sample([[.25,-3.5],[-.25,-3.5],[-.6,-3.5,.6,1.2],[.6,-3.5,.6,1.2]]);
  const grid=n=>Math.round(n*1e6/50800)*50800;
  const before=checkedProposal(s,()=>[
    {id:'R1',dxNm:grid(-35),dyNm:grid(-7.6)},
    {id:'C2',dxNm:grid(-33),dyNm:grid(-7.5),turn:180},
    {id:'R3',dxNm:grid(-40.75),dyNm:grid(-5.5)},
    {id:'C4',dxNm:grid(-43.55),dyNm:grid(-5.5)},
  ]);
  assert.equal(measure(s,before).crossings,3);
  const after=uncrossPeripherals(s,before);
  assert.equal(measure(s,after).crossings,2);
  assert.deepEqual(after.moves.slice(2),before.moves.slice(2));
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
