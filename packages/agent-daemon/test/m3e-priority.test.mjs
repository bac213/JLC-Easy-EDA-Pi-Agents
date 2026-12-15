import test from 'node:test';
import assert from 'node:assert/strict';
import {register} from 'tsx/esm/api';
import {sample} from '../scripts/pcb-cases-v1.mjs';
// The solver and validator must share the same PlacementConflict class.
const loader=register({namespace:'pcb-priority'});
const tsImport=loader.import;
test.after(()=>loader.unregister());
const {preparePeripherals,comparePeripherals}=await tsImport('../src/pcb/peripheralPlan.ts',import.meta.url);
const {checkedProposal}=await tsImport('../src/pcb/peripheralPolicy.ts',import.meta.url);
const {createPcbLayout,drawing}=await tsImport('../src/pcb/layoutService.ts',import.meta.url);
const {peripheralScope}=await tsImport('../src/pcb/peripheralScope.ts',import.meta.url);
const {canTurn,canTurnCap,pose}=await tsImport('../src/pcb/pose.ts',import.meta.url);
const {validateAdvice,withPinNames}=await tsImport('../src/pcb/placementPriority.ts',import.meta.url);
const {fitFeeds,openExits}=await tsImport('../src/pcb/feedEscape.ts',import.meta.url);
const {placementPolicy}=await tsImport('../src/pcb/peripheralPolicy.ts',import.meta.url);
const {relieveExit}=await tsImport('../src/pcb/exitRelief.ts',import.meta.url);
const {measure}=await tsImport('../src/pcb/placementQuality.ts',import.meta.url);
const select=s=>peripheralScope(s,[]).scope.links.filter(l=>!l.active).map(l=>l.ref);

function clockExit(){
  const s=sample([[3.7,0,2,1,-1,'AGND'],[3.7,.42]]);
  const [a,c]=s.parts;
  c.ref='C88';c.addIntoBom=true;
  a.pins[1].net='MCLK';
  s.parts.pop();s.selected=[a.id,c.id];
  return s;
}
test('one grounded capacitor can yield a little reach to open a clock escape, with an exact fallback',()=>{
  const s=clockExit(),r=comparePeripherals(s);
  assert.equal(r.relief?.ref,'C88');
  assert.deepEqual(r.relief.pins,[{number:'2',net:'MCLK'}]);
  assert.equal(r.score.escapeBlocked,0);
  assert.ok(r.relief.deltaNm>0 && r.relief.deltaNm<=1_000_000);
  assert.deepEqual(checkedProposal(s,()=>r.best.moves),r.best);
  assert.deepEqual(checkedProposal(s,()=>r.relief.before.moves),r.relief.before);
  assert.deepEqual(comparePeripherals(s),r);
  for(const change of [s=>s.parts[1].addIntoBom=false,s=>s.parts[0].pins[1].net='AGND']){
    const copy=structuredClone(s);change(copy);
    assert.equal(comparePeripherals(copy).relief,undefined);
  }
});
test('relief preview can be switched back without submitting a pose or bypassing ticket verification',async()=>{
  const scene=clockExit(),r=comparePeripherals(scene);
  let written;
  const service=createPcbLayout({async callCliCommand(path,p){
    if(path==='session.list')return [{sessionId:'one',status:'alive',headless:false}];
    if(!p.args?.plan)return {stamp:'a'.repeat(64),scene:structuredClone(scene)};
    written=p.args.plan;
    return written.moves.length;
  }},fn=>fn());
  const preview=()=>service({action:'preview',session:'one',compare:true});
  for(const choice of ['best','before']){
    const p=await preview();
    assert.equal(p.relief?.ref,'C88');
    assert.ok(p.relief.before.moves[0].mm<p.review.moves[0].mm);
    assert.ok(!('dxNm' in p.relief.before.moves[0]));
    const cmd={action:'confirm',ticket:p.ticket,choice};
    await service(cmd);
    assert.deepEqual(written,choice==='best'?r.best:r.relief.before);
    await assert.rejects(service(cmd),/已过期/);
  }
  scene.parts[0].pins[1].net='AGND';
  const p=await preview();
  await assert.rejects(service({action:'confirm',ticket:p.ticket,choice:'before'}),/请选择/);
});
test('an imaginary connection to the nearest ground pad cannot flip a capacitor',()=>{
  const s=clockExit(),[a,c]=s.parts;
  const pad=a.pins[1];pad.net='AGND';
  const {check}=placementPolicy(s);
  const entry=check(()=>[{id:c.id,turn:270,dxNm:-530*50800,dyNm:4*50800}]);
  assert.equal(relieveExit(s,entry,check,[],[],[]),undefined);
  pad.net='DGND';
  assert.equal(relieveExit(s,entry,check,[],[],[]),undefined);
});
test('ground and empty pads have no escape cost, but real pads still obstruct signal lines',()=>{
  const s=clockExit(),[a,c]=s.parts,pad=a.pins[1];
  const plan=checkedProposal(s,()=>[{id:c.id,dxNm:-525*50800,dyNm:0}]);
  for(const net of ['AGND','GND','DGND1','/analog/AGND','PGND_2','', 'MCLK','A3V3']){
    pad.net=net;
    const exits=new Set(),q=measure(s,plan,undefined,exits);
    const expected=['MCLK','A3V3'].includes(net);
    assert.equal(q.escapeBlocked,Number(expected),net);
    assert.equal(exits.has(pad),expected,net);
    assert.equal(q.blocked,0);
  }
  pad.net='AGND';
  const reversed=checkedProposal(s,()=>[{...plan.moves[0],turn:180}]);
  assert.equal(measure(s,reversed).blocked,1);
});
test('a fitted capacitor with 51 nm outline rounding gets a half turn even in a crowded search',()=>{
  for(const count of [0,20]){
    const rows=Array.from({length:count},(_,i)=>[(i%10-4.5)*.7,i<10?3.7:-3.7,2.1,1.2,i%2?1:-1]);
    const s=sample([...rows,[3.7,0,2.8,1.8,1,'AGND']]),c=s.parts.at(-1);
    c.ref='C95';c.addIntoBom=true;
    c.bounds.maxXNm+=102;
    assert.equal(canTurn(c),false);
    assert.equal(canTurnCap(c),true);
    const result=comparePeripherals(s);
    assert.equal(result.trials,count?245:2);
    assert.equal(result.best.moves.find(m=>m.id===c.id).turn,180);
    const blocked=new Set();
    measure(s,result.best,blocked);
    assert.ok(!blocked.has(c.id));
    assert.deepEqual(result.best,checkedProposal(s,()=>result.best.moves));
  }
});

function supply(){
  const scene=sample([[0,-3.6,2,1,1,'A5V_QSD'],[0,0,2,1],[0,0,2,1]]);
  const [a,r,c,d]=scene.parts;
  a.pins.length=1;
  d.ref='C3';
  for(const b of scene.parts){b.addIntoBom=true;b.pins[0].net='$2N8'}
  r.name='2.2Ω';c.name='10uF';d.name='100nF';
  return scene;
}
const advice=(ref='C2')=>({version:1,choices:[{ref,reason:'局部储能优先'}]});
const exitAdvice=(pin='2',side='left')=>({version:1,choices:[],exits:[{ref:'R1',pin,side,reason:'左边接电源'}]});
test('an enclosed feed gets a local exit by sliding only a bulk capacitor, never through a reserved lane',()=>{
  const s=supply();
  const box=(x,y,w,h)=>({minXNm:(x-w/2)*1e6,minYNm:(y-h/2)*1e6,maxXNm:(x+w/2)*1e6,maxYNm:(y+h/2)*1e6});
  s.obstacles=[-2,2].map(x=>({type:'Region',id:String(x),bounds:box(x,-6.8,.6,1.1),net:'',layer:1}));
  const snap=x=>Math.round(x*1e6/50800)*50800;
  const {check}=placementPolicy(s);
  const entry=check(()=>s.parts.slice(1).map((c,i)=>({id:c.id,
    dxNm:snap((i?-.5:0)-c.xNm/1e6),dyNm:snap([-6.8,-8.5,-4.85][i])})));
  const {ports}=preparePeripherals(s).request;
  const placed=entry.moves.map((m,i)=>pose(s.parts[i+1],m));
  assert.deepEqual(openExits(ports[0],placed,s.board,s.obstacles.map(o=>o.bounds)),[]);
  const priorities=[{ref:'C3',met:true,source:'rule',reason:'小电容'}];
  const result=fitFeeds(s,entry,check,[],ports,priorities);
  assert.equal(result.feeds[0].side,'bottom');
  assert.deepEqual(result.best.moves.filter(m=>m.ref!=='C2'),entry.moves.filter(m=>m.ref!=='C2'));
  assert.deepEqual(result.best,check(()=>result.best.moves));
  const closed=fitFeeds(s,entry,check,[box(0,-9.35,6,.1)],ports,priorities,exitAdvice());
  assert.equal(closed.feeds[0].side,undefined);
  assert.deepEqual(closed.best,entry);
});
test('a feed port is bound by the supply net, independent of pin order and capacitor ranking',()=>{
  for(const pin of ['1','2']){
    const s=supply(),r=s.parts[1];r.pins[0].number=pin==='2'?'1':'2';r.pins[1].number=pin;
    s.parts[3].name='10uF';
    const batch=preparePeripherals(s);
    assert.deepEqual(batch.request.groups,[]);
    const [port]=batch.request.ports;
    assert.ok(Array.isArray(port.initialSides));
    assert.equal(port.ref,'R1');assert.equal(port.pin,pin);assert.equal(port.rail,'A5V_QSD');
    assert.equal(port.target,'1');assert.equal(port.net,'$2N8');
    assert.deepEqual(port.caps.sort(),['C2','C3']);
    assert.deepEqual(validateAdvice(batch.request,exitAdvice(pin)),exitAdvice(pin));
    assert.equal(validateAdvice(batch.request,exitAdvice(r.pins[0].number)),undefined);
    assert.equal(validateAdvice(batch.request,exitAdvice(pin,'x')),undefined);
    const injected=exitAdvice(pin);
    injected.exits[0].dxNm=0;
    assert.equal(validateAdvice(batch.request,injected),undefined);
    assert.equal(validateAdvice(batch.request,{...exitAdvice(pin),exits:[...exitAdvice(pin).exits,...exitAdvice(pin).exits]}),undefined);
    const result=batch.finish(exitAdvice(pin));
    assert.equal(result.feeds[0].pin,pin);
    assert.deepEqual(result.best,checkedProposal(s,()=>result.best.moves));
    assert.ok(!('feeds' in result.best));
    s.selected=s.selected.filter(id=>id!==r.id);
    assert.deepEqual(preparePeripherals(s).request.ports,[]);
  }
});
test('pin functions are advisory, taken only from a fully matched schematic part',()=>{
  const s=supply();s.parts.forEach(c=>c.uniqueId=c.id);
  const sch={...s.target,schematic:'sch',parts:structuredClone(s.parts)};
  sch.parts[0].pins[0].name='VREFH1';
  const {request}=preparePeripherals(s);
  assert.equal(withPinNames(request,s,sch).ports[0].functionName,'VREFH1');
  assert.equal(request.ports[0].functionName,undefined);
  sch.parts[0].pins[0].net='unrelated';
  assert.deepEqual(withPinNames(request,s,sch),request);
  assert.deepEqual(withPinNames(request,s,{...sch,pcb:'other'}),request);
});
test('a submicron outline offset does not change symmetric capacitor pad or readback requirements',()=>{
  const s=supply(),c=s.parts[3];
  c.frame={...c.frame};
  c.frame.maxXNm+=102;c.bounds.maxXNm+=102;
  assert.equal(canTurn(c),false);
  assert.equal(canTurnCap(c),true);
  for(const change of [c=>c.ref='R3',c=>c.fixed=true,c=>c.layer=2,
    c=>c.pins[1].bounds.minXNm+=3,c=>c.pins[1].xNm+=50,
    c=>c.bounds.maxXNm+=200,c=>c.frame.maxYNm+=201]){
    const d=structuredClone(c);change(d);assert.equal(canTurnCap(d),false);
  }
});
test('rank the bypass on a verified supply branch and let an advisor change only that preference',()=>{
  const s=supply(),original=structuredClone(s);
  const batch=preparePeripherals(s,select(s));
  assert.deepEqual(batch.request.groups[0].caps.map(c=>c.ref),['C3','C2']);
  assert.doesNotMatch(JSON.stringify(batch.request),/bounds|xNm|project|tab|uniqueId|dxNm/);
  const normal=batch.finish(),other=batch.finish(advice());
  for(const [plan,ref,source] of [[normal,'C3','rule'],[other,'C2','advisor']]){
    assert.deepEqual(plan.best,checkedProposal(s,()=>plan.best.moves,select(s)));
    const review=drawing(s,plan.best,plan);
    const [priority]=review.priorities;
    assert.equal(priority.source,source);
    assert.equal(priority.ref,ref);
    assert.equal(priority.met,true);
    assert.equal(review.moves.sort((a,b)=>a.mm-b.mm)[0].ref,ref);
    assert.equal(plan.scope.links.find(l=>l.ref===ref).role.kind,'bypass');
    assert.deepEqual(plan.scope.links.find(l=>l.ref==='R1').role,{kind:'feed',rail:'A5V_QSD'});
    assert.equal('priorities' in plan.best,false);
  }
  assert.deepEqual(normal.base,other.base);
  assert.notDeepEqual(normal.best,other.best);
  assert.deepEqual(s,original);
});
test('discard malformed, conflicting or out-of-scope advice atomically',()=>{
  const batch=preparePeripherals(supply()),fallback=batch.finish();
  for(const extra of [{turn:90},{xNm:1},{net:'GND'},{ref:'R1'},{ref:'C99'},{reason:''},{reason:'x'.repeat(301)}]){
    const raw=advice(); Object.assign(raw.choices[0],extra);
    assert.deepEqual(batch.finish(raw),fallback);
  }
  for(const raw of [null,{...advice(),version:2},{...advice(),apply:true},{version:1,choices:[]},
    {version:1,choices:[...advice().choices,...advice('C3').choices]}])assert.deepEqual(batch.finish(raw),fallback);
});
test('a small capacitor on a signal or an ambiguous supply is insufficient evidence',()=>{
  for(const edit of [s=>s.parts.forEach(c=>c.pins[0].net='ADC_Q+'),
    s=>s.parts[1].name='10kΩ',s=>s.parts[1].pins[1].net='CLK',
    s=>s.parts[1].addIntoBom=undefined,s=>s.parts[2].pins[1].net='DGND',
    s=>s.parts[3].name='104',s=>s.parts[3].name='1uF/100nF',s=>s.parts[3].name='0pF',
    s=>s.parts[3].name='10uF',s=>s.parts[3].name='2.2uF',
    s=>s.parts[2].pins[1].net=s.parts[3].pins[1].net='GND_SENSE',
    s=>s.parts[3].addIntoBom=false,s=>s.parts[3].addIntoBom=undefined,
    s=>s.parts.push({...structuredClone(s.parts[1]),id:'r2',ref:'R2'}),
    s=>s.parts.push({...structuredClone(s.parts[1]),id:'r2',pins:[]})]){
    const s=supply();edit(s);
    assert.deepEqual(preparePeripherals(s,select(s)).request.groups,[]);
  }
  for(const value of ['1pF','10nF','0.1µF','0.1μF','0.001mF']){
    const s=supply();s.parts[3].name=value;
    assert.equal(comparePeripherals(s).priorities[0].ref,'C3');
  }
});
test('advisor input and cached decision are isolated, confirmation never requests advice twice',async()=>{
  const scene=supply(),reply=advice();let calls=0,writes=0;
  const service=createPcbLayout({async callCliCommand(path,p){
    if(path==='session.list')return [{sessionId:'one',status:'alive',headless:false}];
    if(!p.args?.plan)return {stamp:'a'.repeat(64),scene:structuredClone(scene)};
    writes++;
    assert.deepEqual(p.args.plan,comparePeripherals(scene,undefined,undefined,advice()).best);
    assert.doesNotMatch(JSON.stringify(p.args),/advisor|储能/);
    return p.args.plan.moves.length;
  }},fn=>fn(),async input=>{calls++;input.groups.length=0;return reply});
  const preview=await service({action:'preview',session:'one',compare:true});
  assert.equal(preview.review.priorities[0].source,'advisor');
  reply.choices[0].ref='C3';
  await service({action:'confirm',ticket:preview.ticket,...preview.translation?{choice:'best'}:{}});
  assert.equal(calls,1);assert.equal(writes,1);
});
test('a pending decision cannot issue an old ticket after a new preview, failures use local rules',async()=>{
  let release,entered;
  const waiting=new Promise(resolve=>entered=resolve);
  const first=new Promise(resolve=>release=resolve);
  let calls=0;
  const service=createPcbLayout({async callCliCommand(path){
    if(path==='session.list')return [{sessionId:'one',status:'alive',headless:false}];
    return {stamp:'a'.repeat(64),scene:supply()};
  }},fn=>fn(),async ()=>{
    if(calls++)throw Error('offline');
    entered();return first;
  });
  const payload={action:'preview',session:'one',compare:true};
  const older=service(payload);
  await waiting;
  const newer=await service(payload);
  assert.equal(newer.review.priorities[0].source,'rule');
  release(advice());
  await assert.rejects(older,/已有更新/);
  await assert.rejects(service({...payload,advice:advice()}),/额外参数/);
  assert.equal(calls,2);
});
test('an inactive bank member remains outside the advice contract and the resulting plan',()=>{
  const s=supply();
  s.selected=s.selected.filter(id=>id!=='C2');
  const batch=preparePeripherals(s);
  assert.deepEqual(batch.request.groups[0].caps.map(c=>c.ref),['C3']);
  assert.deepEqual(batch.finish(advice()),batch.finish());
  assert.ok(!batch.finish().best.moves.some(m=>m.ref==='C2'));
});
