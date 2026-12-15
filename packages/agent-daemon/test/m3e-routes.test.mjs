import test from 'node:test';
import assert from 'node:assert/strict';
import {tsImport} from 'tsx/esm/api';
import {sample} from '../scripts/pcb-cases-v1.mjs';
const {drawing}=await tsImport('../src/pcb/layoutService.ts',import.meta.url);
const {intersects,properCross}=await tsImport('../src/pcb/placementQuality.ts',import.meta.url);
const {expand}=await tsImport('../src/pcb/scene.ts',import.meta.url);
const {relieveExit}=await tsImport('../src/pcb/exitRelief.ts',import.meta.url);
const plan=(...moves)=>({anchor:'U1',moves,skipped:[]});
function place(s,i,x,y,target=i) {
  const c=s.parts[i];
  return {id:c.id,ref:c.ref,dxNm:x*1e6-c.xNm,dyNm:y*1e6-c.yNm,net:c.pins[0].net,pin:'1',target:String(target)};
}
function segments({points}){
  return points.slice(1).map((b,i)=>{
    const a=points[i],x=Math.abs(a.xNm-b.xNm),y=Math.abs(a.yNm-b.yNm);
    assert.ok((x||y)&&(!x||!y||x===y));
    assert.deepEqual(Object.keys(a).sort(),['xNm','yNm']);
    return [a,b];
  });
}
function clock(){
  const s=sample([[3.7,0,2,1,-1,'CLK_OUT'],[3.7,1.2,2,1,-1],[3.7,-1.2],[0,3.7],[0,-3.7]]);
  const [a,r,,far,dnp]=s.parts;
  a.pins[0].net=r.pins[0].net='MCLK';
  far.pins[0].net='CLK_OUT';a.pins[2].net='';
  dnp.addIntoBom=false;
  a.pins[4].net='AGND';
  return s;
}
test('R22 is not a tunnel for the R30 local guide or a clock exit, including rotated and DNP bodies',()=>{
  for(const vertical of [false,true]) for(const exit of [false,true]) {
    const s=sample(vertical?[[3.7,1,3,1,-1],[3.7,0,2,1,-1]]:[[1,-3.7,3,1,1],[0,-3.7,2,1,-1]]);
    const [,r,far]=s.parts;
    r.ref='R22';far.ref='R30';
    const first=vertical?{...place(s,1,5.5,0),turn:270}:place(s,1,0,-5.5);
    const last=vertical?place(s,2,8,0):{...place(s,2,0,-8),turn:270};
    if(exit) r.addIntoBom=false;
    const view=drawing(s,exit?plan(first):plan(first,last));
    const route=view.routes.find(t=>t.net==='S1');
    assert.equal(route.kind,exit?'exit':'local');
    assert.ok(!route.reason,route.reason);
    const body=view.moves.find(m=>m.ref==='R22');
    for(const [a,b] of segments(route)) assert.ok(!intersects(a,b,expand(body.bounds,149999)));
  }
});
test('pre-computed lanes cannot cross a passive, even if it shares their net',()=>{
  const s=sample([[1,-3.7,3,1,1],[0,-3.7,2,1,-1]]);
  const p=plan(place(s,1,0,-5.5),{...place(s,2,0,-8),turn:270});
  s.parts[1].pins[1].net='S1';
  const lane={ref:'C2',points:[{xNm:0,yNm:-3700000},{xNm:0,yNm:-7500000}]};
  const r=drawing(s,p,{channels:[{lanes:[lane]}],unresolved:[]}).routes.find(t=>t.ref==='C2');
  assert.ok(r.reason);
  assert.equal(r.points.length,1);
});
test('a row sealed by R22 yields a red unresolved marker, never an underside shortcut',()=>{
  const s=sample([[1,-3.7,3,1,1],[0,-3.7,2,1,-1]],[[-4,-5.5,5,1],[4,-5.5,5,1]]);
  s.parts[1].ref='R22';
  const p=plan(place(s,1,0,-5.5),{...place(s,2,0,-8),turn:270});
  const r=drawing(s,p).routes.find(t=>t.ref==='C2');
  assert.ok(r.reason);
  assert.equal(r.points.length,1);
});
test('a capacitor beyond the old 1.5 mm projection can yield for a distant clock escape',()=>{
  const s=sample([[3.7,0,2,1,-1],[3.7,.42]]);
  const [a,c,remote]=s.parts;
  c.ref='C94';c.addIntoBom=true;
  a.pins[1].net=remote.pins[0].net='MCLK';
  const before=plan(place(s,1,7,0));
  const check=solve=>plan(...solve());
  const r=relieveExit(s,before,check,[],[],[]);
  assert.deepEqual(r?.relief.pins,[{number:'2',net:'MCLK'}]);
  const out=drawing(s,r.best).routes.find(v=>v.net==='MCLK');
  assert.equal(out.points.length,2);
  assert.ok(out.points.at(-1).xNm>8e6);
  remote.addIntoBom=false;
  assert.equal(relieveExit(s,before,check,[],[],[]),undefined);
});
test('unselected clock escapes past the last row. Staged positions, NC, ground and DNP are not destinations',()=>{
  const s=clock(),p=plan(place(s,2,7,1.2));
  const {routes}=drawing(s,p);
  const [out]=routes.filter(r=>r.kind==='exit');
  assert.deepEqual(routes.filter(r=>r.kind==='exit').map(r=>r.net),['MCLK']);
  assert.equal(out.ref,'U1');assert.equal(out.pin,'1');
  assert.ok(out.points.at(-1).xNm>8e6);
  assert.ok(segments(out).length);
  s.parts[1].xNm=-400e6;
  assert.deepEqual(drawing(s,p).routes,routes);
});
test('series part splits local connection from its far escape and rotation changes both endpoints',()=>{
  const s=clock(),m=place(s,1,5.6,0);
  for(const turn of [0,180]){
    const {routes,moves:[r]}=drawing(s,plan({...m,turn:turn||undefined}));
    const local=routes.find(t=>t.net==='MCLK'),out=routes.find(t=>t.net==='CLK_OUT');
    assert.equal(local.kind,'local');assert.equal(out.kind,'exit');
    assert.equal(out.ref,'R1');assert.equal(out.pin,'2');
    assert.deepEqual(local.points.at(-1),{xNm:r.x,yNm:r.y});
    assert.equal(out.points[0].xNm,11_200_000-r.x);
    for(const [a,b] of segments(local))assert.ok(!intersects(a,b,expand(r.pads[1],149999)));
    for(const [a,b] of segments(out))assert.ok(!intersects(a,b,expand(r.pads[0],149999)));
  }
});
test('external branch survives a local passive. Distinct nets turn around obstacles without crossing',()=>{
  const s=clock();
  s.parts[3].pins[0].net=s.parts[2].pins[0].net;
  const block=sample([],[[5.3,0,.6,.65]]).obstacles[0];
  s.obstacles=[block];
  const {routes}=drawing(s,plan(place(s,2,6.8,1.2)));
  assert.equal(routes.filter(t=>t.kind==='exit').length,2);
  assert.ok(routes.find(t=>t.net==='MCLK').points.length>2);
  for(const t of routes){
    assert.ok(!t.reason);
    for(const [a,b] of segments(t)){
      assert.ok(!intersects(a,b,expand(block.bounds,149999)));
      for(const u of routes) if(t.net!==u.net)
        for(const [c,d] of segments(u))assert.ok(!properCross(a,b,c,d));
    }
  }
});
test('an impassable barrier or board edge leaves only a marked start, never a fake direct line',()=>{
  for(const wall of [true,false]){
    const s=clock();
    if(wall)s.obstacles=sample([],[[4.8,0,.6,40]]).obstacles;
    else s.board.maxXNm=4_600_000;
    const r=drawing(s,plan()).routes.find(t=>t.net==='MCLK');
    assert.ok(r.reason);assert.equal(r.points.length,1);
  }
});
test('a local connection cannot hook around the end of a reserved escape',()=>{
  const s=sample([[3.7,0],[3.7,1,2,1,-1]]);
  s.parts[0].pins[0].net=s.parts[1].pins[0].net='MCLK';
  const {routes}=drawing(s,plan(place(s,2,6,-1)));
  const clock=routes.find(t=>t.net==='MCLK');
  assert.ok(!clock.reason);
  const local=routes.find(t=>t.kind==='local');
  assert.ok(!local.reason);
  assert.ok(local.points.every(p=>p.xNm<clock.points.at(-1).xNm));
  assert.ok(clock.points.at(-1).yNm < -1e6);
  for(const [a,b] of segments(clock)) for(const [c,d] of segments(local))
    assert.ok(!properCross(a,b,c,d));
});
test('a net shared only by the other two passive pads has a local link and no fictitious exit',()=>{
  const s=sample([[3.7,1,2,1,-1,'LINK'],[3.7,-1,2,1,-1,'LINK']]);
  const r=drawing(s,plan(place(s,1,6,1),place(s,2,6,-1))).routes.filter(t=>t.net==='LINK');
  assert.equal(r.length,1);
  assert.equal(r[0].kind,'local');
  assert.deepEqual(r[0].points,[{xNm:6.5e6,yNm:1e6},{xNm:6.5e6,yNm:-1e6}]);
});
test('an existing track obstructs the start. A rotated guide cannot assume a layer change',()=>{
  const s=clock(),m=place(s,1,6,0);
  s.obstacles=sample([],[[4,0,.1,.1]]).obstacles;
  s.obstacles[0].type='Line';
  assert.ok(drawing(s,plan(m)).routes.find(t=>t.net==='MCLK').reason);
  s.obstacles=[];
  s.parts[1].pins[0].layer=2;
  assert.match(drawing(s,plan(m)).routes.find(t=>t.net==='MCLK').reason,/层别/);
});
test('parallel capacitors reuse trunk with no external escape. A reserved bridge counts as a local endpoint',()=>{
  const s=sample([[3.7,0,2,1,-1],[3.7,2,2,1,-1]]);
  s.parts[0].pins.pop();s.parts[2].pins[0].net='S0';
  const p=plan(place(s,1,6,0),place(s,2,6,2,1));
  const {routes}=drawing(s,p);
  assert.equal(routes.length,2);
  assert.ok(routes.every(t=>t.kind==='local'&&!t.reason));
  assert.ok(routes[1].points.some(q=>q.xNm===5.5e6&&q.yNm===0));
  const channel={lanes:[{ref:'R1',points:routes[0].points}],bridge:{ref:'C2',bounds:sample([],[[5,0,.4,.4]]).obstacles[0].bounds}};
  const result=drawing(s,plan(p.moves[0]),{channels:[channel],unresolved:[]});
  assert.deepEqual(result.routes.map(t=>t.points),[channel.lanes[0].points]);
});
