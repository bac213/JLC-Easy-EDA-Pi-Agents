import test from 'node:test';
import assert from 'node:assert/strict';
import {register} from 'tsx/esm/api';
import {sample} from '../scripts/pcb-cases-v1.mjs';
const loader=register({namespace:'m4b'});
test.after(()=>loader.unregister());
const use=name=>loader.import('../src/pcb/'+name+'.ts',import.meta.url);
const {previewCopper,tooCloseToBox}=await use('copperPreview');
const {readCopperRules}=await use('pcbCopperCapture');
const {drawing,createPcbLayout}=await use('layoutService');
const {intersects}=await use('placementQuality');
const {expand}=await use('scene');
test('rounded track ends against a rectangular pad: the diagonal corner distance is Euclidean, not square dilation',()=>{
  const pad={minXNm:0,minYNm:0,maxXNm:700000,maxYNm:280000};
  const a={xNm:830000,yNm:640000},b={xNm:1430000,yNm:40000};
  assert.equal(tooCloseToBox(a,b,pad,279002),false);
  assert.equal(tooCloseToBox(a,b,pad,350000),true);
  assert.equal(tooCloseToBox({xNm:40000,yNm:10000},{xNm:50000,yNm:20000},pad,10),true);
  assert.equal(tooCloseToBox({xNm:-500000,yNm:10000},{xNm:1000000,yNm:10000},pad,10),true);
});
const rules={width:254000,minWidth:127000,maxWidth:2540000,pad:152002,track:101999,edge:299720,other:300000};
function config(){
  const names=['Track','SMD Pad','Via','Board Outline','Hole'];
  const data={'1':{minValue:.127,defaultValue:.254,maxValue:2.54}};
  const def={unit:'mm',isSetDefault:true};
  const c={Physics:{Track:{w:{...def,form:{status:1,data}}}},
    Spacing:{'Safe Spacing':{s:{...def,column:names,row:names,status:0,tables:{1:{status:1,
      content:[[.10199878],[.15200122],[.152],[.29972],[.3]]}}}}}};
  return {getCurrentRuleConfiguration:async()=>({config:c}),
    getNetRules:async()=>[{name:'S0',type:'net',Track:'default','Safe Spacing':'default'}],
    getNetByNetRules:async()=>({'Safe Spacing':[],'Creepage Distance':[]}),
    getRegionRules:async()=>[],getAllDifferentialPairs:async()=>[],getAllNetClasses:async()=>[],
    getAllEqualLengthNetGroups:async()=>[],getAllPadPairGroups:async()=>[]};
}
test('reads editor units, rounds spacing up and fails closed on rule overrides',async()=>{
  const cfg=config();
  assert.deepEqual((await readCopperRules(cfg,['S0'])).rules,rules);
  assert.deepEqual((await readCopperRules(cfg,['S0','unknown'])).nets,['S0']);
  for(const override of [{getNetRules:async()=>[{name:'S0',type:'net',Track:'wide','Safe Spacing':'default'}]},
    {getAllDifferentialPairs:async()=>[{positiveNet:'S0',negativeNet:'S1'}]}])
    assert.deepEqual((await readCopperRules({...cfg,...override},['S0'])).nets,[]);
  for(const override of [{getNetByNetRules:async()=>({'Safe Spacing':[{}]})},{getRegionRules:async()=>[{}]},
    {getCurrentRuleConfiguration:async()=>({config:{}})},{getAllPadPairGroups:async()=>[{}]}])
    await assert.rejects(readCopperRules({...cfg,...override},['S0']));
});
function single(){
  const s=sample([[3.7,0,2,1,-1,'OUT'],[3.7,2]]);
  s.parts[2].pins[0].net='OUT';s.parts[0].pins.pop();s.selected=['U1','R1'];
  const p={anchor:'U1',moves:[{id:'R1',ref:'R1',net:'S0',pin:'1',target:'1',dxNm:-25e6,dyNm:0}],skipped:[]};
  const evidence={stamp:'a'.repeat(64),rules,nets:['S0'],pads:s.parts.flatMap(c=>c.pins.map(p=>p.id)),lines:[]};
  return {s,p,evidence};
}
const preview=(s,p,e)=>previewCopper(s,p,drawing(s,p),e);
test('connects exact posed pads, never across the resistor or to the blue perimeter',()=>{
  const {s,p,evidence}=single();
  const a=preview(s,p,evidence), [trace]=a.segments;
  assert.equal(a.segments.length,1);
  assert.equal(a.exits,1);
  assert.equal(trace.status,'proposed');
  assert.equal(trace.widthMm,.254);
  assert.deepEqual([trace.fromRef,trace.fromPin,trace.toRef,trace.toPin],['U1','1','R1','1']);
  assert.deepEqual(trace.points[0],{xNm:3700000,yNm:0});
  assert.deepEqual(trace.points.at(-1),{xNm:6500000,yNm:0});
  assert.ok(Object.values(trace.checks).every(Boolean));
  assert.deepEqual(preview(s,p,evidence),a);
  assert.doesNotMatch(JSON.stringify(a),/stamp|project|ticket|dxNm|primitiveId/);
});
test('rule width forces rerouting; keepout, unverified pad, layer change and board edge never become false copper',()=>{
  const {s,p,evidence}=single();
  const obstacle=sample([],[[5.2,.38,.5,.3]]).obstacles[0];s.obstacles=[obstacle];
  const [t]=preview(s,p,evidence).segments;
  assert.equal(t.status,'proposed');
  assert.ok(t.points.length>2);
  for(const [i,b] of t.points.slice(1).entries()){
    const a=t.points[i],dx=Math.abs(a.xNm-b.xNm),dy=Math.abs(a.yNm-b.yNm);
    assert.ok((dx||dy)&&(!dx||!dy||dx===dy));
    assert.ok(!intersects(a,b,expand(obstacle.bounds,rules.other+rules.width/2-1)));
  }
  for(const change of [(s,e)=>e.pads=[], (s,e)=>e.nets=[],s=>s.parts[1].pins[0].layer=2,
    s=>s.board.maxXNm=6750000,s=>s.obstacles=sample([],[[5.2,0,.5,40]]).obstacles]){
    const {s,p,evidence}=single();change(s,evidence);
    const [r]=preview(s,p,evidence).segments;
    assert.equal(r.status,'unsupported');
    assert.equal(r.points.length,0);
    assert.ok(r.reason && !r.checks.connected);
  }
});
test('actual existing lines stay separate and cannot be crossed; opposite layer is not a same-layer obstruction',()=>{
  const {s,p,evidence}=single();
  const wall=sample([],[[5,0,.25,30.25]]).obstacles[0];
  s.obstacles=[{...wall,type:'Line',net:'OTHER'}];
  evidence.lines=[{id:wall.id,layer:1,net:'OTHER',width:250000,a:{xNm:5e6,yNm:-15e6},b:{xNm:5e6,yNm:15e6}}];
  const a=preview(s,p,evidence);
  assert.deepEqual(a.segments.map(r=>r.status).sort(),['preserved','unsupported']);
  assert.equal(a.segments.find(r=>r.status==='preserved').widthMm,.25);
  s.obstacles[0].layer=evidence.lines[0].layer=2;
  assert.ok(preview(s,p,evidence).segments.some(r=>r.status==='proposed'));
});
test('same-net branch is rooted at the anchor; no orphan stub when the first pad cannot be reached',()=>{
  const {s,p,evidence}=single();
  const cap=s.parts[2];cap.pins[0].net='S0';s.parts[1].pins[1].net='GND';
  p.moves.push({...p.moves[0],id:cap.id,ref:cap.ref,dxNm:7e6-cap.xNm,dyNm:2e6});
  const v=preview(s,p,evidence);
  assert.equal(v.segments.filter(r=>r.status==='proposed').length,2);
  assert.equal(v.segments[1].fromRef,'R1');
  s.obstacles=sample([],[[5,0,.5,40]]).obstacles;
  assert.ok(preview(s,p,evidence).segments.every(t=>!t.checks.connected));
});
test('a reserved bridge constrains its own lane too; reject invalid lead, non-45° bend and foreign crossing',()=>{
  const {s,p,evidence}=single();
  const view=drawing(s,p);
  const lane={ref:'R1',points:[[3.7,0],[4.2,0],[4.7,.5],[5.5,.5],[6,0],[6.5,0]].map(([x,y])=>({xNm:x*1e6,yNm:y*1e6}))};
  view.channels=[{lanes:[lane],bridge:{ref:'C3',bounds:sample([],[[5,.5,.5,2]]).obstacles[0].bounds}}];
  const read=()=>previewCopper(s,p,view,evidence).segments[0];
  assert.deepEqual(read().points,lane.points);
  lane.points[2].xNm+=100000;
  assert.equal(read().status,'unsupported');
  lane.points[2].xNm-=100000;
  lane.points[0].yNm=10;
  assert.equal(read().status,'unsupported');
  lane.points[0].yNm=0;
  view.routes.push({kind:'exit',net:'MCLK',points:[{xNm:5e6,yNm:.35e6},{xNm:5e6,yNm:1.2e6}]});
  assert.equal(read().status,'unsupported');
});
test('ticket-only copper action never writes; rejects stale canvas, forged geometry and superseded previews',async()=>{
  const {s,evidence}=single();const calls=[];
  s.parts[1].pins[1].net='GND';
  const run=createPcbLayout({async callCliCommand(method,input){
    if(method==='session.list')return [{sessionId:'mock',status:'alive',headless:false}];
    const {code}=input;
    assert.doesNotMatch(code,/\.modify\(|\.save\(|beginCommandGroup|openDocument/);
    if(code.includes('piLayout.copper(')){calls.push('copper');return structuredClone(evidence)}
    calls.push('read');return {scene:s,stamp:'a'.repeat(64)};
  }},fn=>fn());
  const first=await run({action:'preview',session:'mock',compare:true,discover:true});
  const ask={action:'copper',ticket:first.ticket,choice:'best'};
  await assert.rejects(run({...ask,points:[]}),/额外/);
  await assert.rejects(run({...ask,choice:'xx'}));
  const response=await run(ask);
  assert.ok(response.segments.some(r=>r.status==='proposed'));
  evidence.stamp='b'.repeat(64);
  await assert.rejects(run(ask),/失效|变化/);
  await run({action:'cancel',ticket:first.ticket});
  await assert.rejects(run(ask));
  assert.deepEqual(calls,['read','copper','copper']);
});
test('late copper results cannot survive an edit; recomputation uses the new posed coordinates',async()=>{
  const {s,evidence}=single();
  s.parts[1].pins[1].net='GND';
  let release;
  const run=createPcbLayout({async callCliCommand(method,input){
    if(method==='session.list')return [{sessionId:'mock',status:'alive',headless:false}];
    assert.ok(!input.args?.plan);
    if(input.code.includes('piLayout.copper('))return new Promise(resolve=>{release=()=>resolve(evidence)});
    return {scene:s,stamp:evidence.stamp};
  }},fn=>fn());
  const p=await run({action:'preview',session:'mock',compare:true,discover:true});
  const request=ticket=>run({action:'copper',ticket,choice:'best'});
  const delayed=request(p.ticket);
  const wait=async()=>{for(let i=0;i<100&&!release;i++)await new Promise(r=>setTimeout(r,1));assert.ok(release)};
  await wait();
  const next=await run({action:'adjust',ticket:p.ticket,stage:true,edit:{kind:'move',ref:'R1',rightMm:.5,upMm:0}});
  release();await assert.rejects(delayed,/失效/);
  release=undefined;
  const active=request(next.ticket);
  await wait();release();
  const {segments}=await active;
  assert.equal(segments[0].points.at(-1).xNm,next.review.moves[0].x);
  assert.notEqual(next.review.moves[0].x,p.review.moves[0].x);
});
